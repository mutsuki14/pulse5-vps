import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { shareDraftKey, tripleShares } from "./lib/livePlan";
import { SharePresets } from "./SharePresets";

const render = (fields: string[], disabled = false) =>
  renderToStaticMarkup(
    <SharePresets fields={fields} disabled={disabled} apply={() => {}} />,
  );
afterEach(() => vi.unstubAllGlobals());

it("previews a single eight-tier progression, applying it only on request", () => {
  const expected = ["10", "30", "90", "270", "810", "2430", "7290", "21870"];
  expect(tripleShares("10")).toEqual(expected);
  const fields = Array<string>(8).fill("");
  const view = render(fields);
  expect(view).toContain(expected.join(" → ") + " 份");
  expect(view).toContain("按 3 倍填入八档");
  expect(view).not.toMatch(/>30 份<|>90 份<|>810 份</);
  expect(fields).toEqual(Array(8).fill(""));
  expect(render(["10.00", ...expected.slice(1)])).toContain("已按 3 倍填入");
  expect(render([...expected.slice(0, 7), "81"])).toContain("按 3 倍填入八档");
});

it("triples the selected first tier in exact hundredths and rejects overflow", () => {
  expect(tripleShares("10.01")).toEqual([
    "10.01",
    "30.03",
    "90.09",
    "270.27",
    "810.81",
    "2432.43",
    "7297.29",
    "21891.87",
  ]);
  expect(tripleShares("4572.47")?.[7]).toBe("9999991.89");
  for (const first of ["0", "0.001", "-1", "1e4", "4572.48", "9999999.99"]) {
    expect(tripleShares(first)).toBeUndefined();
    expect(render([first, ...Array(7).fill("")])).toContain(
      'disabled="">按 3 倍填入八档',
    );
  }
});

it("previews only complete browser presets and locks every action when disabled", () => {
  const saved = ["10", "30.5", "90", "270", "810", "270", "90", "10"];
  const presets = [saved, saved.slice(1), [...saved.slice(1), "0.001"]];
  const store = new Map(
    presets.map((values, i) => [
      shareDraftKey + ".preset." + (i + 1),
      JSON.stringify(values),
    ]),
  );
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) });
  const fields = Array<string>(8).fill("");
  const view = render(fields);
  expect(view).toContain(saved.join(" / ") + " 份");
  expect(view.match(/>填入八档<\/button>/g)).toHaveLength(1);
  expect(view.match(/disabled="">保存当前八档<\/button>/g)).toHaveLength(2);
  expect(render(saved)).toContain("与当前相同");
  expect(render(Array<string>(8).fill("10"), true)).not.toMatch(
    /<button(?![^>]*disabled)/,
  );
});
