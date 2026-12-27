/** A value of a TLA+ state, with records and functions over 1..n as objects and arrays. */
export type TlaValue = string | number | boolean | TlaValue[] | { [key: string]: TlaValue };
export type TlaState = Record<string, TlaValue>;

export interface Edge {
  from: string;
  action: string;
  to: string;
}
export interface StateGraph {
  states: Map<string, TlaState>;
  initial: string[];
  edges: Map<string, Edge[]>;
}

function parseValue(text: string): TlaValue {
  return JSON.parse(
    text
      .replaceAll("[", "{")
      .replaceAll("]", "}")
      .replaceAll("<<", "[")
      .replaceAll(">>", "]")
      .replace(/(\w+) \|->/g, '"$1":')
      .replaceAll("TRUE", "true")
      .replaceAll("FALSE", "false"),
  ) as TlaValue;
}

function parseState(label: string): TlaState {
  const text = label.replaceAll("\\n", "\n").replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  return Object.fromEntries(
    text
      .split(/^\/\\ /m)
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf(" = ");
        return [line.slice(0, at), parseValue(line.slice(at + 3))];
      }),
  );
}

/** Reads what TLC writes with `-dump dot,actionlabels`. */
export function parseStateGraph(dot: string): StateGraph {
  const graph: StateGraph = { states: new Map(), initial: [], edges: new Map() };
  for (const line of dot.split("\n")) {
    const edge = /^(-?\d+) -> (-?\d+) \[label="(\w+)"/.exec(line);
    if (edge) {
      const [, from, to, action] = edge;
      const known = graph.edges.get(from);
      if (known) known.push({ from, action, to });
      else graph.edges.set(from, [{ from, action, to }]);
      continue;
    }
    const node = /^(-?\d+) \[label="(.*?)"(,style = filled)?\];?$/.exec(line);
    if (!node) continue;
    graph.states.set(node[1], parseState(node[2]));
    if (node[3]) graph.initial.push(node[1]);
  }
  return graph;
}

/** Walks from the initial states that together take every edge at least once. */
export function* coveringWalks(graph: StateGraph): Generator<{ start: string; edges: Edge[] }> {
  const left = new Map([...graph.edges].map(([from, edges]) => [from, [...edges]]));
  const pathToOpenEdge = (from: string): Edge[] | undefined => {
    const reachedBy = new Map<string, Edge | undefined>([[from, undefined]]);
    for (const state of reachedBy.keys()) {
      if (left.get(state)?.length) {
        const path: Edge[] = [];
        for (let edge = reachedBy.get(state); edge; edge = reachedBy.get(edge.from))
          path.unshift(edge);
        return path;
      }
      for (const edge of graph.edges.get(state) ?? [])
        if (!reachedBy.has(edge.to)) reachedBy.set(edge.to, edge);
    }
    return undefined;
  };
  /** The edge to the state with the most open edges, so that a walk does not end early in a deleted job. */
  const takeOpenEdge = (from: string): Edge | undefined => {
    const open = left.get(from) ?? [];
    const openAt = (edge: Edge): number => left.get(edge.to)?.length ?? 0;
    const best = open.reduce((a, b, index) => (openAt(b) > openAt(open[a]) ? index : a), 0);
    return open.splice(best, 1)[0];
  };
  for (const start of graph.initial) {
    for (let path = pathToOpenEdge(start); path; path = pathToOpenEdge(start)) {
      const edges = path;
      let state = edges.at(-1)?.to ?? start;
      for (let next = takeOpenEdge(state); next; next = takeOpenEdge(state)) {
        edges.push(next);
        state = next.to;
      }
      yield { start, edges };
    }
  }
}
