/**
 * Makes every transition of formal/CronRuns.tla with the real CronService and CronRepository, and
 * compares the state after each. `check.sh` calls it with the state graph that TLC dumped.
 */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { type CronJob, CronRepository } from "../../src/db/repositories/cronRepository";
import { GuildSettingsRepository } from "../../src/db/repositories/guildSettings";
import { applyMigrations } from "../../src/db/schema";
import { CronService } from "../../src/services/cronService";
import { SettingsService } from "../../src/services/settingsService";
import { coveringWalks, type Edge, parseStateGraph, type TlaState } from "./stateGraph";

const START = Date.parse("2026-09-29T00:00:00Z");
const INTERVAL = 5 * 60_000;
/** One count of the model's clock. A time skipped while the feature is off comes a millisecond later than others. */
const COUNT = INTERVAL + 60_000;
const actor = {
  permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
  roleIds: [],
};

type Caller = "tick" | "manual";
type Stage = "settings" | "resolve" | "generate" | "send";
interface Wait {
  stage: Stage;
  succeed: () => void;
  fail: () => void;
}
/** One call of tick() or runNow(), and what it waits for. */
interface Call {
  done: boolean;
  wait?: Wait;
}
interface Process {
  service: CronService;
  closing: boolean;
  calls: Record<Caller, Call | undefined>;
}

/** The variables of the model that the code shows; `ver` and `slot` of a run are only in its locals. */
interface Observed {
  clock: number;
  enabled: boolean;
  job: { status: string; ver: number; next: number; fails: number };
  tick: string[];
  manual: string[];
  closing: boolean[];
}
interface ModelState extends TlaState {
  clock: number;
  enabled: boolean;
  job: Observed["job"];
  tick: { pc: string }[];
  manual: { pc: string }[];
  closing: boolean[];
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Migrating for every walk took half of the run. */
const migrated = ((): Uint8Array => {
  const db = new Database(":memory:");
  applyMigrations(db);
  return db.serialize();
})();

class Bot {
  private readonly db = Database.deserialize(migrated);
  private readonly repo: CronRepository;
  private readonly settings: SettingsService;
  private readonly panel: CronService;
  private readonly processes: Process[];
  /** Whose step is being made: the waits that begin during it are that call's. */
  private stepping: Call | undefined;
  private clock = 0;
  private jobId = 0;

  constructor(processes: number) {
    this.repo = new CronRepository(this.db);
    this.settings = new SettingsService(new GuildSettingsRepository(this.db, "free/model"));
    this.panel = this.service(this.settings);
    this.processes = Array.from({ length: processes }, () => ({
      service: this.service(this.waitingSettings()),
      closing: false,
      calls: { tick: undefined, manual: undefined },
    }));
  }

  private service(settings: SettingsService): CronService {
    return new CronService(
      this.repo,
      settings,
      {
        generateScheduledResponse: async () => {
          await this.wait("generate");
          return { text: "answer", model: "free/model" };
        },
        interpretCronSchedule: async () => "",
      },
      {
        resolve: async () => {
          await this.wait("resolve");
          return {
            parentId: null,
            send: () => this.wait("send"),
            notifyPaused: async () => {},
          };
        },
      },
      () => START + this.clock * COUNT,
    );
  }

  /** Only the first read of a call is a wait of its own; the model has the later ones in "resolve". */
  private waitingSettings(): SettingsService {
    const { settings } = this;
    return Object.assign(Object.create(settings) as SettingsService, {
      getGuildSettings: async (guildId: string) => {
        if (this.stepping && !this.stepping.wait) await this.wait("settings");
        return settings.getGuildSettings(guildId);
      },
    });
  }

  private wait(stage: Stage): Promise<void> {
    const call = this.stepping;
    // Outside a step only `create` runs, which resolves the destination of the proposal.
    if (!call) return Promise.resolve();
    return new Promise((resolve, reject) => {
      call.wait = { stage, succeed: resolve, fail: () => reject(new Error("failed")) };
    });
  }

  async create(once: boolean, fails: number): Promise<void> {
    await this.settings.setSwitch("guild", "cronEnabled", true);
    const proposed = await this.panel.createProposal(
      {
        guildId: "guild",
        channelId: "channel",
        userId: "user",
        name: "name",
        prompt: "prompt",
        schedule: once ? new Date(START + INTERVAL).toISOString() : "5m",
        silent: false,
      },
      actor,
    );
    if (!proposed.ok) throw new Error(proposed.reason);
    const approved = await this.panel.approveProposal(
      proposed.value.proposal.id,
      "guild",
      "user",
      actor,
    );
    if (!approved.ok) throw new Error(approved.reason);
    this.jobId = approved.value.id;
    for (let count = 0; count < fails; count++)
      this.repo.saveFailure(this.jobId, approved.value.version, START, "failed");
  }

  private get job(): CronJob | null {
    return this.repo.getJob(this.jobId);
  }

  private begin(process: Process, caller: Caller): void {
    const call: Call = { done: false };
    process.calls[caller] = call;
    this.stepping = call;
    const work =
      caller === "tick"
        ? process.service.tick()
        : process.service.runNow(this.jobId, "guild", actor, this.job?.version ?? 0);
    void work.then(() => {
      call.done = true;
    });
  }

  private async change(action: string): Promise<void> {
    const version = this.job?.version ?? 0;
    if (action === "Advance") this.clock++;
    else if (action === "Toggle") {
      const { cronEnabled } = await this.settings.getGuildSettings("guild");
      await this.settings.setSwitch("guild", "cronEnabled", !cronEnabled);
    } else if (action === "Pause")
      await this.panel.pauseJob(this.jobId, "guild", "user", actor, version);
    else if (action === "Resume") await this.panel.resumeJob(this.jobId, "guild", actor, version);
    else if (action === "WebSearch")
      await this.panel.setJobWebSearch(this.jobId, "guild", actor, version, !this.job?.webSearch);
    else if (action === "Delete")
      await this.panel.deleteJob(this.jobId, "guild", "user", actor, version);
    else throw new Error(`No step for the action ${action}`);
  }

  /** `index` is the process of an action that has one. */
  async step(action: string, index: number | undefined): Promise<void> {
    this.stepping = undefined;
    if (index === undefined) await this.change(action);
    else {
      const process = this.processes[index];
      const caller: Caller = action.startsWith("Tick") ? "tick" : "manual";
      if (action === "Stop") {
        process.closing = true;
        void process.service.stop();
      } else if (action === "TickStart" || action === "ManualStart") this.begin(process, caller);
      else {
        this.stepping = process.calls[caller];
        const wait = this.stepping?.wait;
        if (!wait) throw new Error(`${action} with nothing to wait for`);
        if (action.endsWith("Fail")) wait.fail();
        else wait.succeed();
      }
    }
    await settle();
  }

  /** What the setInterval of a running bot does whatever the state is. */
  async tickAgain(index: number): Promise<void> {
    this.stepping = undefined;
    await this.processes[index].service.tick();
    await settle();
  }

  async observe(): Promise<Observed> {
    const { job } = this;
    const waits = (caller: Caller): string[] =>
      this.processes.map(({ calls }) => {
        const call = calls[caller];
        return !call || call.done ? "idle" : (call.wait?.stage ?? "nothing");
      });
    return {
      clock: this.clock,
      enabled: (await this.settings.getGuildSettings("guild")).cronEnabled,
      job: job
        ? {
            status: job.status,
            ver: job.version,
            next: job.nextRunAt === null ? 0 : Math.ceil((job.nextRunAt - START) / COUNT),
            fails: job.failCount,
          }
        : { status: "gone", ver: 0, next: 0, fails: 0 },
      tick: waits("tick"),
      manual: waits("manual"),
      closing: this.processes.map(({ closing }) => closing),
    };
  }

  async close(): Promise<void> {
    this.stepping = undefined;
    for (const { service, calls } of this.processes) {
      void service.stop();
      for (const call of [calls.tick, calls.manual]) call?.wait?.succeed();
    }
    await settle();
    this.db.close();
  }
}

function expected({ clock, enabled, job, tick, manual, closing }: ModelState): Observed {
  return {
    clock,
    enabled,
    job,
    tick: tick.map(({ pc }) => pc),
    manual: manual.map(({ pc }) => pc),
    closing,
  };
}

/** TLC labels an edge with the action only; an action of a process always changes a variable of that process. */
function processOf(before: ModelState, after: ModelState): number | undefined {
  const index = before.closing.findIndex((_, process) =>
    (["tick", "manual", "closing"] as const).some(
      (name) => !isDeepStrictEqual(before[name][process], after[name][process]),
    ),
  );
  return index < 0 ? undefined : index;
}

for (const level of ["info", "warn"] as const) console[level] = () => {};
/** tick() catches and logs an error, and could then still end in the state that the model expects. */
const errors: unknown[] = [];
console.error = (line: unknown) => {
  errors.push(line);
};

const [path, kind] = process.argv.slice(2);
const graph = parseStateGraph(await Bun.file(path).text());
const stateOf = (id: string): ModelState => graph.states.get(id) as ModelState;
const probed = new Set<string>();
let steps = 0;
let walks = 0;
if (graph.initial.length === 0) throw new Error(`${path} holds no initial state`);

const made = new Set<Edge>();
for (const { start, edges } of coveringWalks(graph)) {
  walks++;
  const first = stateOf(start);
  const bot = new Bot(first.closing.length);
  await bot.create(kind === "once", first.job.fails);
  const taken: string[] = [];
  const check = async (id: string, action: string): Promise<void> => {
    taken.push(action);
    const actual = await bot.observe();
    const wanted = expected(stateOf(id));
    if (errors.length === 0 && isDeepStrictEqual(actual, wanted)) return;
    console.log(`The code left the model after: ${taken.join(", ")}`);
    console.log(`model: ${JSON.stringify(wanted)}\ncode:  ${JSON.stringify(actual)}`);
    for (const error of errors) console.log(`logged: ${error}`);
    process.exit(1);
  };
  /** Where the model lets no tick begin, the next interval must change nothing. */
  const probe = async (id: string): Promise<void> => {
    if (probed.has(id)) return;
    probed.add(id);
    const starts = (graph.edges.get(id) ?? [])
      .filter(({ action }) => action === "TickStart")
      .map((edge: Edge) => processOf(stateOf(id), stateOf(edge.to)));
    for (const index of first.closing.keys()) {
      if (starts.includes(index)) continue;
      await bot.tickAgain(index);
      await check(id, `tick() of process ${index + 1} again`);
    }
  };
  await check(start, "the start");
  await probe(start);
  for (const edge of edges) {
    const { from, action, to } = edge;
    made.add(edge);
    const index = processOf(stateOf(from), stateOf(to));
    await bot.step(action, index);
    await check(to, index === undefined ? action : `${action}(${index + 1})`);
    await probe(to);
    steps++;
  }
  await bot.close();
}
console.log(
  `the code made ${made.size} transitions between ${probed.size} states (${steps} steps, ${walks} walks)`,
);
process.exit(0);
