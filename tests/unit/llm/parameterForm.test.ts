import { describe, expect, test } from "bun:test";
import {
  formatParameterValues,
  PARAMETER_FORM_LABELS,
  PARAMETER_FORMS,
  PARAMETER_KEYS,
  type ParameterForm,
  parameterFields,
  parseParameterFormValues,
} from "../../../src/llm/parameters";
import { buildSettingsModal } from "../../../src/utils/configPanel";

describe("LLM parameter forms", () => {
  test("puts every parameter in exactly one form and keeps every description within Discord's limit", () => {
    const forms = Object.keys(PARAMETER_FORM_LABELS) as ParameterForm[];
    const grouped = forms.flatMap((form) => PARAMETER_FORMS[form]);
    expect([...grouped].sort()).toEqual([...PARAMETER_KEYS].sort());
    expect(new Set(grouped).size).toBe(PARAMETER_KEYS.length);
    expect(PARAMETER_FORM_LABELS).toEqual({ sampling: "応答の傾向", output: "長さと推論" });
    expect(PARAMETER_FORMS.sampling).toEqual([
      "temperature",
      "top_p",
      "top_k",
      "presence_penalty",
      "frequency_penalty",
    ]);
    expect(PARAMETER_FORMS.output).toEqual([
      "max_output_tokens",
      "reasoning_effort",
      "reasoning_max_tokens",
      "verbosity",
    ]);
    for (const form of forms) {
      const fields = parameterFields(form);
      expect(fields.length).toBeLessThanOrEqual(5);
      for (const field of fields) {
        expect(Array.from(field.description).length).toBeLessThanOrEqual(100);
      }
    }
  });

  test("derives the accepted ranges in descriptions and errors from the parameter schemas", () => {
    const temperature = parameterFields("sampling").find((field) => field.key === "temperature");
    expect(temperature?.description).toBe(
      "0 から 2 の数。高いほど表現がばらつく。空欄なら上書きしない。",
    );
    expect(
      parameterFields("output").find((field) => field.key === "max_output_tokens")?.description,
    ).toStartWith("1 以上の整数。");
    expect(parseParameterFormValues("sampling", { temperature: "3", top_k: "1.5" })).toEqual({
      errors: [
        "`temperature` は 0 から 2 の数で入力してください。",
        "`top_k` は 0 以上の整数で入力してください。",
      ],
    });
    expect(parseParameterFormValues("output", { max_output_tokens: "0" })).toEqual({
      errors: ["`max_output_tokens` は 1 以上の整数で入力してください。"],
    });
  });

  test("trims and normalizes full-width digits, treating blank and unset as no override", () => {
    expect(
      parseParameterFormValues("sampling", {
        temperature: " ０．７ ",
        top_p: "",
        top_k: "  ",
        presence_penalty: " unset ",
        frequency_penalty: "-１．５",
      }),
    ).toEqual({ value: { temperature: 0.7, frequency_penalty: -1.5 } });
  });

  test.each([0, 9e-7])("takes back the stored value %p as the form shows it", (temperature) => {
    const field = JSON.parse(
      JSON.stringify(
        buildSettingsModal(
          "sampling",
          { scope: "guild" },
          0,
          JSON.stringify({ temperature }),
        ).toJSON(),
      ),
    ).components[0].component;
    expect(parseParameterFormValues("sampling", { temperature: field.value })).toEqual({
      value: { temperature },
    });
  });

  test.each(["0x1", "0b1", "Infinity", "NaN", "1,0", "1_0", "1e"])(
    "rejects %s rather than accepting what Number() accepts",
    (input) => {
      expect(parseParameterFormValues("sampling", { temperature: input })).toEqual({
        errors: ["`temperature` は 0 から 2 の数で入力してください。"],
      });
    },
  );

  test("accepts enum options and reports invalid enum values with their accepted choices", () => {
    expect(
      parseParameterFormValues("output", {
        reasoning_effort: "high",
        verbosity: "unset",
      }),
    ).toEqual({ value: { reasoning_effort: "high" } });
    expect(parseParameterFormValues("output", { reasoning_effort: "extreme" })).toEqual({
      errors: [
        "`reasoning_effort` は none、minimal、low、medium、high、xhigh、max のいずれかで入力してください。",
      ],
    });
  });

  test("formats parameter values with backticked names", () => {
    expect(formatParameterValues({ temperature: 0.7, top_p: 0.9 })).toBe(
      "`temperature` 0.7、`top_p` 0.9",
    );
    expect(
      formatParameterValues(
        { temperature: 0.7, max_output_tokens: 120 },
        PARAMETER_FORMS.sampling,
        "\n",
      ),
    ).toBe("`temperature` 0.7");
    expect(formatParameterValues({ temperature: 0, top_k: 0 })).toBe("`temperature` 0、`top_k` 0");
  });
});
