import { describe, expect, it } from "vitest";
import { compact } from "../src/tools/format";
import { nameMatchesTokens, normalize, primarySearchTerm, queryTokens, scoreStationName, trainKey } from "../src/core/text";
import { formatClock, formatTimeRelative, localToDate, parseTimeInput, toApiTime } from "../src/core/time";
import { distanceKm } from "../src/core/geo";

describe("time", () => {
  const now = new Date("2026-12-11T15:30:00Z"); // 16:30 in Berlin (CET)

  it("converts German local time to UTC in winter and summer", () => {
    expect(localToDate(2026, 12, 11, 16, 42).toISOString()).toBe("2026-12-11T15:42:00.000Z");
    expect(localToDate(2026, 7, 1, 16, 42).toISOString()).toBe("2026-07-01T14:42:00.000Z");
  });

  it("parses user input", () => {
    expect(parseTimeInput(undefined, now)).toEqual(now);
    expect(parseTimeInput("jetzt", now)).toEqual(now);
    expect(parseTimeInput("17:05", now).toISOString()).toBe("2026-12-11T16:05:00.000Z");
    expect(parseTimeInput("17.05 Uhr", now).toISOString()).toBe("2026-12-11T16:05:00.000Z");
    expect(parseTimeInput("+30", now).toISOString()).toBe("2026-12-11T16:00:00.000Z");
    expect(parseTimeInput("in 15 min", now).toISOString()).toBe("2026-12-11T15:45:00.000Z");
    expect(parseTimeInput("2026-12-12T08:15", now).toISOString()).toBe("2026-12-12T07:15:00.000Z");
    expect(parseTimeInput("2026-12-12T08:15:00Z", now).toISOString()).toBe("2026-12-12T08:15:00.000Z");
  });

  it("rolls a clock time far in the past over to the next day", () => {
    const lateEvening = new Date("2026-12-11T22:30:00Z"); // 23:30 Berlin
    expect(parseTimeInput("05:10", lateEvening).toISOString()).toBe("2026-12-12T04:10:00.000Z");
  });

  it("rejects invalid input", () => {
    expect(() => parseTimeInput("morgen früh", now)).toThrow(/Ungültige Zeitangabe/);
    expect(() => parseTimeInput("25:00", now)).toThrow();
  });

  it("formats times in German local time", () => {
    expect(formatClock("2026-12-11T15:42:00Z")).toBe("16:42");
    expect(formatTimeRelative("2026-12-11T23:15:00Z", now)).toBe("12.12. 00:15");
    expect(toApiTime(new Date("2026-12-11T15:42:10.123Z"))).toBe("2026-12-11T15:42:10Z");
  });
});

describe("text matching", () => {
  it("normalises umlauts, punctuation and synonyms", () => {
    expect(normalize("Köln Messe/Deutz")).toBe("koeln messe deutz");
    expect(queryTokens("Köln Hauptbahnhof")).toEqual(["koeln", "hbf"]);
    expect(queryTokens("Frankfurt am Main")).toEqual(["frankfurt", "main"]);
  });

  it("picks the most specific word for upstream searches", () => {
    expect(primarySearchTerm("Köln Hbf")).toBe("köln");
    expect(primarySearchTerm("Flughafen Düsseldorf")).toBe("düsseldorf");
    expect(primarySearchTerm("Hauptbahnhof")).toBe("hauptbahnhof");
  });

  it("matches station names by city and further tokens", () => {
    expect(nameMatchesTokens("Köln Hbf", ["koeln"])).toBe(true);
    expect(nameMatchesTokens("Köln Messe/Deutz", ["koeln"])).toBe(true);
    expect(nameMatchesTokens("Frankfurt (Main) Hbf", ["frankfurt", "hbf"])).toBe(true);
    expect(nameMatchesTokens("Köln/Bonn Flughafen", ["bonn"])).toBe(false);
    expect(nameMatchesTokens("Köln Hbf", ["koeln", "messe"])).toBe(false);
  });

  it("ranks the main station first for a plain city name", () => {
    const names: Array<[string, number]> = [
      ["Köln Süd", 4],
      ["Köln Messe/Deutz", 2],
      ["Köln Hbf", 1],
      ["Köln-Mülheim", 3],
    ];
    const ranked = [...names].sort((a, b) => scoreStationName(b[0], "Köln", b[1]) - scoreStationName(a[0], "Köln", a[1]));
    expect(ranked[0]?.[0]).toBe("Köln Hbf");
    expect(scoreStationName("Düsseldorf Flughafen", "Flughafen Düsseldorf", 2)).toBeGreaterThan(
      scoreStationName("Düsseldorf Hbf", "Flughafen Düsseldorf", 1),
    );
  });

  it("normalises train designations", () => {
    expect(trainKey("ICE 945")).toBe("ICE945");
    expect(trainKey("re-1")).toBe("RE1");
  });
});

describe("helpers", () => {
  it("computes distances", () => {
    const dus = { latitude: 51.21996, longitude: 6.794316 };
    const cgn = { latitude: 50.943029, longitude: 6.958729 };
    expect(distanceKm(dus, cgn)).toBeGreaterThan(32);
    expect(distanceKm(dus, cgn)).toBeLessThan(34);
  });

  it("compacts output objects", () => {
    expect(compact({ a: 1, b: undefined, c: false, d: [], e: {}, f: 0, g: { h: null } })).toEqual({ a: 1, f: 0 });
  });
});
