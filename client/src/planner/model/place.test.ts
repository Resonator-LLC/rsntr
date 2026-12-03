import { describe, expect, it } from "vitest";
import { findPlace } from "./place";

const answer = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("finding a place by its name", () => {
  it("asks the map search for the name and takes the first answer", async () => {
    let asked = "";
    const get = (async (url: string) => {
      asked = url;
      return new Response(
        JSON.stringify([
          { lat: "40.1776121", lon: "44.5125849", display_name: "Yerevan, Armenia" },
        ]),
      );
    }) as unknown as typeof fetch;
    expect(await findPlace(" Cafe X, Yerevan ", get)).toEqual({
      lat: 40.17761,
      lon: 44.51258,
      name: "Yerevan, Armenia",
    });
    expect(asked).toBe(
      "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=Cafe%20X%2C%20Yerevan",
    );
  });

  it("asks the service the server names", async () => {
    let asked = "";
    const get = (async (url: string) => {
      asked = url;
      return new Response("[]");
    }) as unknown as typeof fetch;
    expect(await findPlace("Yerevan", get, "https://search.example.com:8443")).toBeNull();
    expect(asked).toBe("https://search.example.com:8443/search?format=jsonv2&limit=1&q=Yerevan");
  });

  it("finds nothing for nothing, and says so when the map knows no such place", async () => {
    expect(await findPlace("  ", answer([{ lat: "1", lon: "2" }]))).toBeNull();
    expect(await findPlace("nowhere at all", answer([]))).toBeNull();
    expect(await findPlace("odd", answer([{ lat: "x", lon: "y" }]))).toBeNull();
  });

  it("fails when the search does", async () => {
    await expect(findPlace("Yerevan", answer({}, 503))).rejects.toThrow("503");
  });
});
