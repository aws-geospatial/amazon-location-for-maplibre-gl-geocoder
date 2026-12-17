// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// E2E suite for @aws/amazon-location-for-maplibre-gl-geocoder, run the way the
// README's browser example uses it: a page loads the geocoder bundle and
// @aws/amazon-location-client with script tags, builds a GeoPlacesClient with
// an API key, and calls the geocoder through its globals. scripts/run-e2e.sh
// installs Playwright in a temp directory, copies this file there, and sets
// BUNDLE_URL (a CDN URL) or BUNDLE_FILE (a bundle extracted from an
// `npm pack` tarball).
//
// The geocoder functions catch service errors and return empty results, so
// every test checks that it got results back.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

import { chromium, firefox, webkit } from "playwright";

const REGION = process.env.AWS_REGION ?? "us-east-1";
const BROWSER = process.env.BROWSER ?? "chromium";
const CLIENT_URL = "https://cdn.jsdelivr.net/npm/@aws/amazon-location-client@1";
const { BUNDLE_URL, BUNDLE_FILE, API_KEY } = process.env;

// Positions are [longitude, latitude].
const DOWNTOWN_AUSTIN = [-97.7431, 30.2672];
const UT_AUSTIN_TOWER = [-97.7394, 30.2862];

let server;
let browser;
let page;
const pageErrors = [];

/** The page's console errors since the last call, for an assertion message. */
function takePageErrors() {
  // Redact API keys, which appear in request URLs as key=<value>.
  const errors = pageErrors.splice(0).map((e) => e.replace(/key=[^&\s'"]+/g, "key=REDACTED"));
  return errors.length ? ` Page errors: ${errors.join(" | ")}` : "";
}

before(async () => {
  assert.ok(BUNDLE_URL || BUNDLE_FILE, "BUNDLE_URL or BUNDLE_FILE env var must be provided");
  assert.ok(API_KEY, "API_KEY env var must be provided");
  const bundle = BUNDLE_FILE ? await readFile(BUNDLE_FILE) : undefined;
  const src = BUNDLE_FILE ? "/amazonLocationMaplibreGeocoder.js" : BUNDLE_URL;
  const html = `<!doctype html><html><head>
<script src="${src}"></script>
<script src="${CLIENT_URL}"></script>
</head><body></body></html>`;

  // Serve the page over http, bound to loopback only, so requests carry a
  // normal web origin, as they do on a customer's site.
  server = createServer((req, res) => {
    if (bundle && req.url === src) {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(bundle);
    } else {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  browser = await { chromium, firefox, webkit }[BROWSER].launch();
  page = await browser.newPage();
  // The geocoder logs a caught service error with console.error, so keep the
  // page's errors to show in a failed assertion.
  page.on("console", (msg) => {
    if (msg.type() === "error") pageErrors.push(msg.text());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const loaded = await page.evaluate(() => ({
    geocoder: typeof globalThis.amazonLocationMaplibreGeocoder?.buildAmazonLocationMaplibreGeocoder,
    client: typeof globalThis.amazonLocationClient?.GeoPlacesClient,
  }));
  assert.equal(loaded.geocoder, "function", "expected the bundle to define amazonLocationMaplibreGeocoder");
  assert.equal(loaded.client, "function", "expected the client bundle to define amazonLocationClient");

  // Build the geocoder once in the page, the way the README does.
  await page.evaluate(
    ({ apiKey, region }) => {
      const { GeoPlacesClient, withAPIKey } = globalThis.amazonLocationClient;
      const client = new GeoPlacesClient(withAPIKey(apiKey, region).getClientConfig());
      globalThis.testGeocoder = globalThis.amazonLocationMaplibreGeocoder.buildAmazonLocationMaplibreGeocoder(client, {
        enableAll: true,
      });
    },
    { apiKey: API_KEY, region: REGION },
  );
});

after(async () => {
  await browser?.close();
  server?.close();
});

test("getPlacesGeocoder returns the MapLibre control", async () => {
  const hasOnAdd = await page.evaluate(() => typeof globalThis.testGeocoder.getPlacesGeocoder()?.onAdd === "function");
  assert.ok(hasOnAdd, "expected getPlacesGeocoder to return a MapLibre control");
});

test("getSuggestions (Suggest)", async () => {
  const count = await page.evaluate(
    async (bias) =>
      (
        await globalThis.testGeocoder.amazonLocationApi.getSuggestions({
          query: "tacos",
          proximity: bias,
          language: ["en"],
        })
      ).suggestions.length,
    DOWNTOWN_AUSTIN,
  );
  assert.ok(count > 0, "expected suggestions for tacos in Austin" + takePageErrors());
});

test("forwardGeocode (SearchText) and searchByPlaceId (GetPlace)", async () => {
  const result = await page.evaluate(async (bias) => {
    const api = globalThis.testGeocoder.amazonLocationApi;
    const { features } = await api.forwardGeocode({
      query: "4420 N Lamar Blvd, Austin, TX",
      proximity: bias,
      language: ["en"],
      limit: 5,
    });
    const placeId = features[0]?.id;
    const { place } = placeId ? await api.searchByPlaceId({ query: placeId, language: "en" }) : {};
    return { featureCount: features.length, placeId, placeName: place?.place_name };
  }, DOWNTOWN_AUSTIN);
  assert.ok(result.featureCount > 0, "expected forwardGeocode to return at least one feature" + takePageErrors());
  assert.ok(result.placeId, "expected the first feature to have a place ID" + takePageErrors());
  assert.ok(result.placeName, "expected searchByPlaceId to return the place" + takePageErrors());
});

test("reverseGeocode (ReverseGeocode)", async () => {
  const count = await page.evaluate(
    async (position) =>
      (await globalThis.testGeocoder.amazonLocationApi.reverseGeocode({ query: position, language: "en", limit: 1 }))
        .features.length,
    UT_AUSTIN_TOWER,
  );
  assert.ok(count > 0, "expected reverseGeocode to return an address for the UT Tower" + takePageErrors());
});
