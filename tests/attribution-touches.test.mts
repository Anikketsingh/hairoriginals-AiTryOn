/**
 * tests/attribution-touches.test.mts
 *
 * The last-touch cookie and the sanitiser that guards what the server copies
 * onto device_sessions (lib/attribution-store.ts) for the marketing report.
 * Run with: npm test
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  ATTR_COOKIE,
  LAST_ATTR_COOKIE,
  captureClientAttribution,
  deserializeAttribution,
  isMarketingTouch,
  parseAttribution,
  sanitizeAttribution,
} from "../lib/attribution.ts";

const HOST = "aitryon.hairoriginals.com";
const jar = new Map<string, string>();

Object.defineProperty(globalThis, "document", {
  configurable: true,
  get: () => ({
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(raw: string) {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
    },
  }),
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  get: () => ({ location: { protocol: "https:", host: HOST } }),
});

const read = (name: string) => deserializeAttribution(jar.get(name));
const land = (search: string, referrer = "") => parseAttribution(search, referrer, `https://${HOST}/${search}`);

test("tagged links and external referrers are marketing touches; reloads are not", () => {
  assert.equal(isMarketingTouch(land("?utm_source=fb"), HOST), true);
  assert.equal(isMarketingTouch(land("", "https://www.google.com/"), HOST), true);
  assert.equal(isMarketingTouch(land(""), HOST), false);
  assert.equal(isMarketingTouch(land("", `https://${HOST}/result`), HOST), false);
  assert.equal(isMarketingTouch(land("", "not a url"), HOST), false);
});

test("first touch sticks while last touch follows the latest campaign", () => {
  jar.clear();
  captureClientAttribution(land("?utm_source=facebook&utm_medium=paid&utm_campaign=diwali"));
  captureClientAttribution(land(""));
  captureClientAttribution(land("?utm_source=google&utm_medium=cpc&utm_campaign=brand"));

  assert.equal(read(ATTR_COOKIE)?.utm_campaign, "diwali");
  assert.equal(read(LAST_ATTR_COOKIE)?.utm_campaign, "brand");
});

test("a direct first visit writes first touch but no last touch", () => {
  jar.clear();
  captureClientAttribution(land(""));
  assert.ok(read(ATTR_COOKIE));
  assert.equal(read(LAST_ATTR_COOKIE), null);
});

test("sanitizeAttribution keeps known keys only and requires a real landed_at", () => {
  const clean = sanitizeAttribution({
    landed_at: "2026-12-01T10:00:00Z",
    utm_source: "  facebook ",
    referrer: "https://instagram.com/",
    evil: "<script>",
    utm_medium: 42,
    paid: false,
  });
  assert.deepEqual(clean, {
    landed_at: "2026-12-01T10:00:00.000Z",
    paid: true,
    utm_source: "facebook",
    referrer: "https://instagram.com/",
  });

  assert.equal(sanitizeAttribution({ utm_source: "x" }), null);
  assert.equal(sanitizeAttribution({ landed_at: "yesterday" }), null);
  assert.equal(sanitizeAttribution(null), null);
  assert.equal(sanitizeAttribution(["a"]), null);
  assert.equal(sanitizeAttribution({ landed_at: "2026-12-01T10:00:00Z", utm_campaign: "x".repeat(900) })?.utm_campaign?.length, 500);
});
