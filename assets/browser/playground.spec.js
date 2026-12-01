import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

import { expect, test } from "@playwright/test"

/**
 * A deliberately small suite against the `mix dev` playground.
 *
 * It is not an acceptance suite. Its job is to stand guard over the four things
 * that have actually broken in this library — all of them in the DOM or the
 * canvas, where neither ExUnit nor `node --test` can see:
 *
 *   - the view recentring itself to zoom 2 on every marker update (0.1)
 *   - the initial fit framing the shapes and leaving markers off-screen (0.2)
 *   - an open popup silently restored to `hidden` by a LiveView patch (0.2)
 *   - a tile URL built with the wrong FORMAT, which renders as nothing at all
 *
 * One scenario reaches out to Carto's real vector tile CDN rather than
 * stubbing it: a vector basemap is `ol-mapbox-style` fetching a style
 * document, its sprite, and MVT tiles, then building OL vector layers from
 * all three, none of which a stubbed 1x1 PNG can stand in for. It is the only
 * place that whole pipeline is exercised end to end.
 *
 * Each scenario below was confirmed to go red when its bug is reintroduced. A
 * regression test nobody has watched fail proves nothing.
 */

// 1×1 transparent PNG. Served for every tile request whatever format was asked
// for — the browser reads the Content-Type, not the URL, and we only care which
// URLs Rover *builds*. That keeps the suite offline and deterministic.
const TILE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
)

const MAP = "#clients"
const CANVAS = "#clients-canvas"

/**
 * A WMTS capabilities document for one layer, in the shape the Géoportail's own
 * takes — the real one is megabytes, and none of the rest of it is read.
 *
 * The grid is what the test is about: OpenLayers has to take the matrix
 * identifiers, the top-left corner and the row/column order from *here* rather
 * than assume them, which is the whole difference between this and the XYZ
 * shortcut the `:ign_*` presets take.
 */
function wmtsCapabilities({ layer, matrixSet, template }) {
  const matrices = Array.from({ length: 15 }, (_, z) => {
    const size = 2 ** z

    return `<TileMatrix>
      <ows:Identifier>${z}</ows:Identifier>
      <ScaleDenominator>${559082264.0287178 / size}</ScaleDenominator>
      <TopLeftCorner>-20037508.3427892 20037508.3427892</TopLeftCorner>
      <TileWidth>256</TileWidth>
      <TileHeight>256</TileHeight>
      <MatrixWidth>${size}</MatrixWidth>
      <MatrixHeight>${size}</MatrixHeight>
    </TileMatrix>`
  }).join("")

  return `<?xml version="1.0" encoding="UTF-8"?>
<Capabilities xmlns="http://www.opengis.net/wmts/1.0" xmlns:ows="http://www.opengis.net/ows/1.1" version="1.0.0">
  <Contents>
    <Layer>
      <ows:Title>Miniature</ows:Title>
      <ows:WGS84BoundingBox>
        <ows:LowerCorner>-180 -85.0511287798066</ows:LowerCorner>
        <ows:UpperCorner>180 85.0511287798066</ows:UpperCorner>
      </ows:WGS84BoundingBox>
      <ows:Identifier>${layer}</ows:Identifier>
      <Style isDefault="true"><ows:Identifier>normal</ows:Identifier></Style>
      <Format>image/jpeg</Format>
      <TileMatrixSetLink><TileMatrixSet>${matrixSet}</TileMatrixSet></TileMatrixSetLink>
      <ResourceURL format="image/jpeg" resourceType="tile" template="${template}"/>
    </Layer>
    <TileMatrixSet>
      <ows:Identifier>${matrixSet}</ows:Identifier>
      <ows:SupportedCRS>urn:ogc:def:crs:EPSG::3857</ows:SupportedCRS>
      ${matrices}
    </TileMatrixSet>
  </Contents>
</Capabilities>`
}

/** Stub the tile server and record every URL that was requested. */
async function stubTiles(page) {
  const urls = []

  // First, so that every route registered after it wins: Playwright matches
  // handlers in reverse order of registration. What is left for this one to
  // answer is whatever nothing else claimed, and the answer is no.
  await refuseTheNetwork(page)

  // The playground's second map is on `:carto_light` on every page, so a test
  // that stubs only the main map's tiles still reaches out to the network for
  // that one.
  await stubCartoRasterTiles(page)

  await page.route("**://data.geopf.fr/**", (route) => {
    urls.push(route.request().url())

    return route.fulfill({
      status: 200,
      contentType: "image/png",
      // OpenLayers asks for tiles with crossOrigin="anonymous"; without this the
      // image load fails and the map is blank for a reason that has nothing to do
      // with the code under test.
      headers: { "access-control-allow-origin": "*" },
      body: TILE,
    })
  })

  return urls
}

/**
 * Everything a scenario is entitled to fail on, gathered per page.
 *
 * One list, because it is asserted empty in one place at the end of every
 * scenario. `refuseTheNetwork` fills it before the test body starts and
 * `failOnPageErrors` goes on filling the same one, so a refused request and a
 * console error are the same kind of news.
 */
const problemLists = new WeakMap()

function problemsFor(page) {
  if (!problemLists.has(page)) problemLists.set(page, [])

  return problemLists.get(page)
}

/**
 * Refuse every request that would leave the machine.
 *
 * A guard, not an optimisation, and it is here because the invariant drifted
 * once without anybody noticing: the playground renders a second map on
 * `:carto_light`, so for months every scenario fetched real tiles for it. That
 * held until a CI runner was answered without an `access-control-allow-origin`
 * header, and the CORS console error failed "does not yank the view when a
 * marker moves" — a test about marker updates.
 *
 * A suite that talks to the network is a monitor of other people's uptime
 * dressed as a guard, and this one runs with `retries: 0`. Adding a map, a
 * basemap preset or a font to the playground now fails the scenario that added
 * it rather than quietly borrowing someone's CDN.
 */
async function refuseTheNetwork(page) {
  const problems = problemsFor(page)

  await page.route("**", (route) => {
    const { hostname } = new URL(route.request().url())

    if (hostname === "127.0.0.1" || hostname === "localhost") return route.continue()

    // Into the same list `failOnPageErrors` fills, which every scenario asserts
    // is empty. Aborting alone is not enough: a dependency nothing paints with
    // — a webfont, a sprite sheet, a beacon — would be refused in silence and
    // the suite would stay green, which is the drift this guard exists to stop.
    problems.push(`refused a request to ${route.request().url()} — stub it or add a fixture`)

    return route.abort()
  })
}

/**
 * Stub the three raster Carto endpoints the same way as the IGN tiles above, so
 * the playground's second map — `:carto_light` on every page — and cycling
 * through the presets are both fast and offline. Their URLs are all under
 * `basemaps.cartocdn.com` but never overlap the vector style document
 * (`.../gl/*-gl-style/style.json`) or its tile source
 * (`tiles.basemaps.cartocdn.com`), which stay unstubbed for the vector scenario.
 */
async function stubCartoRasterTiles(page) {
  await page.route(
    "**://basemaps.cartocdn.com/{light_all,dark_all,rastertiles/voyager}/**",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        headers: { "access-control-allow-origin": "*" },
        body: TILE,
      })
  )
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures")

/**
 * Serve the vector basemap from fixtures captured off Carto's own endpoints.
 *
 * This scenario was the last one in the suite reaching the network, and the
 * failure it invites is the one that has already bitten: a CDN that answers a
 * CI runner without the header the browser wants logs a console error, and the
 * test fails for a reason that has nothing to do with the code under test.
 *
 * The fixtures are the real documents, pruned to what can be served without a
 * second round of them: the 27 symbol layers are dropped, and with them the
 * sprite sheet, the glyph ranges and the webfonts `ol-mapbox-style` pulls from
 * jsdelivr for `text-font`. What is left is the real style's background, fills
 * and lines over a real vector tile, which is what this test is about — that
 * `apply()` builds a group that paints.
 *
 * What it no longer proves is that the style Carto publishes today is still one
 * OpenLayers can read. Nothing in the suite does, deliberately: a test that
 * fails when a third party changes something is a monitor, not a guard, and
 * this suite has `retries: 0`.
 */
async function stubVectorBasemap(page) {
  const tile = gunzipSync(readFileSync(join(FIXTURES, "carto-voyager-tile.mvt.gz")))

  await page.route("**://basemaps.cartocdn.com/gl/**/style.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: readFileSync(join(FIXTURES, "carto-voyager-style.json"), "utf8"),
    })
  )

  // The style's source is rewritten to this host in the fixture, so nothing
  // under `tiles*.basemaps.cartocdn.com` is asked for at all — and a request
  // that escapes the rewrite has an obviously fake host to show for it.
  await page.route("**://vector.test/tiles.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: readFileSync(join(FIXTURES, "carto-voyager-tiles.json"), "utf8"),
    })
  )

  // One tile, for every coordinate asked for. A vector tile's geometry is in
  // its own local coordinate space, so the same bytes render as a plausible
  // map wherever they are placed.
  await page.route("**://vector.test/**.mvt", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/vnd.mapbox-vector-tile",
      headers: { "access-control-allow-origin": "*" },
      body: tile,
    })
  )
}

/**
 * Whether anything has been painted at a given pixel, across every canvas OL has
 * rendered into the map element — the basemap's own canvas among them.
 *
 * Vector tiles are drawn as vector data straight onto a `<canvas>`, not an image
 * element, so unlike a cross-origin raster tile there is no CORS taint to worry
 * about when reading pixels back out. Compositing every layer's canvas onto one
 * scratch canvas and reading a single pixel from it mirrors what the browser
 * itself shows the user, without assuming which canvas belongs to which layer.
 */
async function canvasHasPaintedPixelAt(page, selector, pixel) {
  return page.evaluate(
    ([sel, point]) => {
      const root = document.querySelector(sel)
      const canvases = Array.from(root.querySelectorAll("canvas")).filter(
        (canvas) => canvas.width > 0 && canvas.height > 0
      )
      if (canvases.length === 0) return false

      const composite = document.createElement("canvas")
      composite.width = canvases[0].width
      composite.height = canvases[0].height
      const ctx = composite.getContext("2d")
      canvases.forEach((canvas) => ctx.drawImage(canvas, 0, 0))

      const { data } = ctx.getImageData(point.x, point.y, 1, 1)
      return data[3] !== 0
    },
    [selector, pixel]
  )
}

/** Fail the test on anything the page logs as broken. Cheap, and catches a lot. */
function failOnPageErrors(page) {
  const problems = problemsFor(page)

  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`))
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console.error: ${message.text()}`)
  })

  return problems
}

/**
 * A pixel inside the canvas with neither a marker nor a shape under it.
 *
 * Hard-coding a corner does not survive: the map is 28rem tall, not the viewport,
 * and the zoom control, scale line and attribution each own one. Asking the map
 * which pixels are empty is both correct and self-adjusting.
 */
async function emptyPixel(page) {
  const pixel = await page.evaluate((selector) => {
    const rover = document.querySelector(selector)._rover
    const [width, height] = rover.map.getSize()

    // Inset well clear of the controls in every corner.
    for (let x = 60; x < width - 60; x += 20) {
      for (let y = 60; y < height - 60; y += 20) {
        const { marker, shape } = rover.featureAt([x, y])
        if (!marker && !shape) return { x, y }
      }
    }

    return null
  }, MAP)

  if (!pixel) throw new Error("no empty pixel on the map to click")

  return pixel
}

/**
 * A pixel carrying a shape and no marker, on the given map.
 *
 * The centre of a shape's extent is not good enough: markers win hit-test ties, and
 * on a 10rem map showing the same content the pins cover much of the geometry. Ask
 * the map which pixels are actually the shape's.
 */
async function shapePixel(page, selector) {
  const pixel = await page.evaluate((sel) => {
    const rover = document.querySelector(sel)._rover
    const [width, height] = rover.map.getSize()

    for (let x = 4; x < width - 4; x += 4) {
      for (let y = 4; y < height - 4; y += 4) {
        const { marker, shape } = rover.featureAt([x, y])
        if (shape && !marker) return { x, y }
      }
    }

    return null
  }, selector)

  if (!pixel) throw new Error(`no shape-only pixel on ${selector}`)

  return pixel
}

/**
 * A pixel carrying geometry loaded from a `shape_source`, and nothing else.
 *
 * Asks the layer, not `featureAt`. `featureAt` hit-tests that layer only when
 * something is listening for its clicks, and the scenario this helper matters
 * most to is the one where nothing is — the backdrop that must stay scenery.
 */
async function sourceShapePixel(page) {
  const pixel = await page.evaluate((sel) => {
    const rover = document.querySelector(sel)._rover
    const [width, height] = rover.map.getSize()

    for (let x = 4; x < width - 4; x += 4) {
      for (let y = 4; y < height - 4; y += 4) {
        const coordinate = rover.map.getCoordinateFromPixel([x, y])
        const loaded = rover.urlShapeLayer.source.getFeaturesAtCoordinate(coordinate)
        const at = rover.featureAt([x, y])

        if (loaded.length > 0 && !at.marker && !at.shape) return { x, y }
      }
    }

    return null
  }, MAP)

  if (!pixel) throw new Error("no pixel carrying url-loaded geometry alone")

  return pixel
}

/**
 * A pixel carrying a cluster of more than one marker.
 *
 * Not the centroid of an arbitrary group: `ol/source/Cluster` groups every feature
 * in the source, not only the visible ones, so a group's centre is often off-screen
 * and unclickable. Scanning for one the map itself reports guarantees both.
 */
async function clusterPixel(page, selector, avoid = null) {
  const pixel = await page.evaluate(
    ([sel, keepClear]) => {
      const rover = document.querySelector(sel)._rover
      const [width, height] = rover.map.getSize()
      const far = (x, y) =>
        !keepClear || Math.hypot(x - keepClear.x, y - keepClear.y) > keepClear.radius

      for (let x = 50; x < width - 50; x += 8) {
        for (let y = 50; y < height - 50; y += 8) {
          if (far(x, y) && rover.featureAt([x, y]).cluster) return { x, y }
        }
      }

      return null
    },
    [selector, avoid]
  )

  if (!pixel) throw new Error(`no clickable cluster on ${selector}`)

  return pixel
}

/**
 * A pixel carrying a group of exactly one marker — which is drawn as its own pin and
 * is the only kind of grouped marker that can still open a popup.
 */
async function soloPixel(page, selector) {
  const pixel = await page.evaluate((sel) => {
    const rover = document.querySelector(sel)._rover
    const [width, height] = rover.map.getSize()

    for (let x = 50; x < width - 50; x += 6) {
      for (let y = 50; y < height - 50; y += 6) {
        const hit = rover.featureAt([x, y])
        if (hit.marker && !hit.cluster) return { x, y, id: hit.marker.id }
      }
    }

    return null
  }, selector)

  if (!pixel) throw new Error(`no lone marker on ${selector}`)

  return pixel
}

/**
 * Where a shape's first vertex is on screen, in pixels relative to the canvas.
 *
 * Mirrors markerPixel: read from the feature's own geometry rather than
 * guessing, so the answer follows the map instead of assuming it.
 */
function shapeVertexPixel(page, selector, shapeId) {
  return page.evaluate(
    ([sel, id]) => {
      const rover = document.querySelector(sel)._rover
      const entry = rover.shapeLayer.entries.get(String(id))
      if (!entry) return null

      // Already projected (the feature's own geometry, not raw GeoJSON degrees).
      const coordinate = entry.features[0].getGeometry().getCoordinates()[0][0]
      const [x, y] = rover.map.getPixelFromCoordinate(coordinate)
      return { x, y }
    },
    [selector, shapeId]
  )
}

/** The pixel midway along a shape's first edge — on the outline, not on a vertex. */
function shapeEdgeMidpointPixel(page, selector, shapeId) {
  return page.evaluate(
    ([sel, id]) => {
      const rover = document.querySelector(sel)._rover
      const entry = rover.shapeLayer.entries.get(String(id))
      if (!entry) return null

      const ring = entry.features[0].getGeometry().getCoordinates()[0]
      const mid = [(ring[0][0] + ring[1][0]) / 2, (ring[0][1] + ring[1][1]) / 2]
      const [x, y] = rover.map.getPixelFromCoordinate(mid)
      return { x, y }
    },
    [selector, shapeId]
  )
}

/** Wait until the hook has mounted and handed us the map. */
async function mapReady(page) {
  await page.waitForFunction(
    (selector) => Boolean(document.querySelector(selector)?._rover),
    MAP,
    { timeout: 15_000 }
  )
}

/**
 * Where a marker is on screen, in pixels relative to the canvas.
 *
 * Read from the feature's own geometry, so no projection maths happens here and
 * the answer follows the map rather than assuming it.
 */
function markerPixel(page, id) {
  return page.evaluate(
    ([selector, markerId]) => {
      const rover = document.querySelector(selector)._rover
      const feature = rover.markerLayer.featureById(markerId)
      if (!feature) return null

      const [x, y] = rover.map.getPixelFromCoordinate(feature.getGeometry().getCoordinates())
      return { x, y }
    },
    [MAP, id]
  )
}

/**
 * The state of the drawing mode, read off the map itself.
 *
 * `drawing` is what `Rover.start_drawing/3` armed; `sketch` is how many features
 * are sitting in the scratch layer. The pair is what distinguishes "the sketch
 * became a shape" from "the sketch is still a sketch", and neither is visible in
 * the DOM.
 */
function drawState(page) {
  return page.evaluate((selector) => {
    const rover = document.querySelector(selector)._rover

    return {
      drawing: rover.drawing ? rover.drawing.type : null,
      sketch: rover.drawLayer.source.getFeatures().length,
      shapes: rover.shapeLayer.entries.size,
    }
  }, MAP)
}

/** Click a sequence of canvas-relative points, in order. */
async function clickPath(page, points) {
  const canvas = page.locator(CANVAS)

  for (const point of points) {
    await canvas.click({ position: point })
  }
}

/**
 * Press Tab until the focused element matches, and return its focus key.
 *
 * The zoom controls live inside the canvas and come first in the tab order, so
 * the number of presses is a property of the controls the map was given rather
 * than something worth hard-coding.
 */
async function tabTo(page, selector, limit = 8) {
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press("Tab")

    const key = await page.evaluate(
      (sel) => (document.activeElement.matches(sel) ? document.activeElement.dataset.roverFocus : null),
      selector
    )

    if (key) return key
  }

  return null
}

test.describe("the playground", () => {
  test("builds IGN tile URLs the Géoportail accepts", async ({ page }) => {
    const urls = await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)
    await expect.poll(() => urls.length).toBeGreaterThan(0)

    const plan = urls[0]

    // The plan layer is PNG. Asking for the wrong format gets an
    // InvalidParameterValue XML document where a tile should be — which renders as
    // nothing, with no error anywhere. That shipped once.
    expect(decodeURIComponent(plan)).toContain("LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2")
    expect(decodeURIComponent(plan)).toContain("FORMAT=image/png")

    // The placeholders must be substituted, and TILEROW must carry y while
    // TILECOL carries x. Swap them and the map loads, wrong.
    expect(plan).toMatch(/TILEMATRIX=\d+/)
    expect(plan).toMatch(/TILEROW=\d+/)
    expect(plan).toMatch(/TILECOL=\d+/)
    expect(plan).not.toContain("{z}")

    urls.length = 0
    await page.getByRole("button", { name: /^Tiles:/ }).click()
    await expect.poll(() => urls.length).toBeGreaterThan(0)

    // The orthophotography layer is JPEG, and does not answer to PNG.
    const ortho = decodeURIComponent(urls[0])
    expect(ortho).toContain("LAYER=ORTHOIMAGERY.ORTHOPHOTOS")
    expect(ortho).toContain("FORMAT=image/jpeg")

    expect(problems).toEqual([])
  })

  test("opens a marker popup on click and closes it on the map", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await expect(popup).toBeHidden()

    const pixel = await markerPixel(page, 1)
    expect(pixel).not.toBeNull()

    await page.locator(CANVAS).click({ position: pixel })
    await expect(popup).toBeVisible()
    await expect(popup).toContainText("Atelier")

    await page.locator(CANVAS).click({ position: await emptyPixel(page) })
    await expect(popup).toBeHidden()

    expect(problems).toEqual([])
  })

  test("Escape typed in a text field elsewhere on the page leaves a popup open", async ({
    page,
  }) => {
    // The popup listens for Escape on the document. A search box or a form next
    // to the map uses Escape for itself, and must not close the popup as well.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(popup).toBeVisible()

    await page.evaluate(() => {
      const input = document.createElement("input")
      input.id = "outside-field"
      document.body.append(input)
    })
    await page.locator("#outside-field").focus()
    await page.keyboard.press("Escape")

    await expect(popup).toBeVisible()

    expect(problems).toEqual([])
  })

  test("Escape typed in a field inside the popup still closes it", async ({ page }) => {
    // The field belongs to the popup: Escape there is the popup's to answer.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(popup).toBeVisible()

    await popup.evaluate((node) => {
      const input = document.createElement("input")
      input.id = "inside-field"
      node.append(input)
    })
    await page.locator("#inside-field").focus()
    await page.keyboard.press("Escape")

    await expect(popup).toBeHidden()

    expect(problems).toEqual([])
  })

  test("a pin on a shape wins a press beside its icon, inside the shape", async ({ page }) => {
    // With a hit tolerance OpenLayers ranks candidates by distance, not by
    // layer: the polygon under the pointer comes back before the pin a few
    // pixels away. featureAt must keep looking until it has seen the pin, or
    // the shape takes the click, the tooltip and the move.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // Without a source-shape handler: with one, the old stop never fired on a
    // shape, and the bug hid.
    await page.goto("/?shapes=parcel&source_click=off")
    await mapReady(page)

    const result = await page.evaluate((selector) => {
      const el = document.querySelector(selector)
      const rover = el._rover

      // A filled square under every pin, so "inside the shape" is everywhere.
      const [parcel] = JSON.parse(el.dataset.roverShapes)
      rover.setShapes([
        {
          ...parcel,
          rev: "cover",
          geometry: {
            type: "Polygon",
            coordinates: [[[4.6, 45.6], [5.1, 45.6], [5.1, 45.95], [4.6, 45.95], [4.6, 45.6]]],
          },
        },
      ])
      rover.map.renderSync()

      const on = (layer, pixel, hitTolerance) =>
        rover.map.hasFeatureAtPixel(pixel, { layerFilter: (l) => l === layer, hitTolerance })

      for (const feature of rover.markerLayer.source.getFeatures()) {
        const [cx, cy] = rover.map.getPixelFromCoordinate(feature.getGeometry().getCoordinates())

        for (let dx = -20; dx <= 20; dx += 1) {
          for (let dy = -40; dy <= 12; dy += 1) {
            const pixel = [cx + dx, cy + dy]
            if (
              !on(rover.markerLayer.layer, pixel, 0) &&
              on(rover.markerLayer.layer, pixel, 6) &&
              on(rover.shapeLayer.layer, pixel, 0)
            ) {
              return { found: true, marker: Boolean(rover.featureAt(pixel).marker) }
            }
          }
        }
      }

      return { found: false }
    }, MAP)

    expect(result.found, "no pixel beside a pin and inside the parcel").toBe(true)
    expect(result.marker, "the parcel took a press meant for the pin").toBe(true)

    expect(problems).toEqual([])
  })

  test("opens a shape popup where the shape was clicked", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // The parcel alone, so there is a large filled polygon to aim at.
    await page.goto("/?shapes=parcel")
    await mapReady(page)

    const popup = page.locator(`${MAP} [data-rover-popup-for="shape:parcel"]`)
    await expect(popup).toBeHidden()

    const inside = await shapePixel(page, MAP)

    await page.locator(CANVAS).click({ position: inside })
    await expect(popup).toBeVisible()
    await expect(popup).toContainText("AB 214")

    // Anchored near the click, not at some far-off centroid.
    const anchored = await page.evaluate(() => {
      const node = document.querySelector('#clients [data-rover-popup-for="shape:parcel"]')
      return { left: parseFloat(node.style.left), top: parseFloat(node.style.top) }
    })

    expect(Math.abs(anchored.left - inside.x)).toBeLessThan(4)
    expect(anchored.top).toBeLessThan(inside.y)

    await page.locator(CANVAS).click({ position: await emptyPixel(page) })
    await expect(popup).toBeHidden()

    expect(problems).toEqual([])
  })

  test("a marker and a shape sharing an id open their own popups", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    // Marker 1 and no shape called 1 in the demo, but the selectors must still be
    // distinct — a bare id would have both nodes answering to one query.
    const markerPopup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    const shapePopup = page.locator(`${MAP} [data-rover-popup-for="shape:parcel"]`)

    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(markerPopup).toBeVisible()
    await expect(shapePopup).toBeHidden()

    expect(problems).toEqual([])
  })

  test("opens a shape popup with no server handler wired", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    // The second map has a shape popup and no on_* attributes whatsoever. A shape
    // click keyed on the configured event alone would never reach it, and the popup
    // would simply never open — marker popups need no server, and neither should
    // these.
    const popup = page.locator('#mini [data-rover-popup-for="shape:parcel"]')
    await expect(popup).toBeHidden()

    const inside = await shapePixel(page, "#mini")

    await page.locator("#mini-canvas").click({ position: inside })
    await expect(popup).toBeVisible()
    await expect(popup).toContainText("no handler wired")

    expect(problems).toEqual([])
  })

  test("shows a shape tooltip on hover", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=parcel")
    await mapReady(page)

    const inside = await shapePixel(page, MAP)

    await page.locator(CANVAS).hover({ position: inside })

    const tooltip = page.locator(`${MAP} .rover-tooltip`)
    await expect(tooltip).toBeVisible()
    await expect(tooltip).toContainText("Parcel AB 214")

    expect(problems).toEqual([])
  })

  test("a scenery shape does not swallow the map click under it", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // The parcel with neither on_shape_click nor a <:shape_popup>: pure scenery.
    // Its fill is hit-testable across the whole interior, so a click inside it
    // that did not reach on_map_click would mean the polygon claimed it.
    await page.goto("/?shapes=parcel&scenery=1")
    await mapReady(page)

    const inside = await shapePixel(page, MAP)

    // Not a target either: no pointer cursor over something a click does nothing to.
    await page.locator(CANVAS).hover({ position: inside })
    const cursor = await page.evaluate((sel) => document.querySelector(sel).style.cursor, CANVAS)
    expect(cursor).toBe("")

    await page.locator(CANVAS).click({ position: inside })
    await expect(page.locator(".log")).toContainText("map clicked at")

    expect(problems).toEqual([])
  })

  test("renders a heat field, and rebuilds it only when the revision changes", async ({
    page,
  }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const heat = () =>
      page.evaluate((selector) => {
        const layer = document.querySelector(selector)._rover.heatmapLayer
        return {
          count: layer.source.getFeatures().length,
          rev: layer.rev,
          radius: layer.layer.getRadius(),
          blur: layer.layer.getBlur(),
          visible: layer.layer.getVisible(),
        }
      }, MAP)

    expect((await heat()).count).toBe(0)

    await page.getByRole("button", { name: /^Heatmap:/ }).click()
    await expect(page.locator(".log")).toContainText("heatmap on")

    const on = await heat()
    expect(on.count).toBe(180)
    // The style has to reach the layer, not just the payload.
    expect(on.radius).toBe(14)
    expect(on.blur).toBe(22)
    expect(on.visible).toBe(true)

    // An unrelated update must not rebuild the field. Comparing the revision proves
    // nothing — it would be the same string either way — so tag a feature and see
    // whether it survives. A rebuild replaces every feature and loses the tag.
    await page.evaluate((selector) => {
      const features = document.querySelector(selector)._rover.heatmapLayer.source.getFeatures()
      features[0].set("__probe", "tagged", true)
    }, MAP)

    await page.getByRole("button", { name: "Move the first one" }).click()
    await expect(page.locator(".log")).toContainText("moved marker 1")

    const survived = await page.evaluate((selector) => {
      const features = document.querySelector(selector)._rover.heatmapLayer.source.getFeatures()
      return features.length > 0 && features[0].get("__probe")
    }, MAP)

    expect(survived, "the heat field was rebuilt for nothing").toBe("tagged")
    expect((await heat()).count).toBe(180)

    // A style-only change is the case the layer's revision check exists for: the
    // payload changes, so the hook does call reconcile, and the new radius must be
    // applied without throwing away the points.
    await page.getByRole("button", { name: /^Heat radius:/ }).click()
    await expect(page.locator(".log")).toContainText("style only")

    const restyled = await heat()
    expect(restyled.radius, "the new radius was not applied").toBe(20)

    const stillTagged = await page.evaluate((selector) => {
      const features = document.querySelector(selector)._rover.heatmapLayer.source.getFeatures()
      return features.length > 0 && features[0].get("__probe")
    }, MAP)

    expect(stillTagged, "restyling rebuilt the whole field").toBe("tagged")

    await page.getByRole("button", { name: /^Heatmap:/ }).click()
    await expect(page.locator(".log")).toContainText("heatmap off")
    expect((await heat()).count).toBe(0)

    expect(problems).toEqual([])
  })

  test("keeps an open popup open across a LiveView patch", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(popup).toBeVisible()

    // `hidden` is a static attribute in the template, so every re-render of the
    // marker comprehension restores it. The popup used to vanish here while the
    // client still believed it was open.
    await page.getByRole("button", { name: "Move the first one" }).click()
    await expect(page.locator(".log")).toContainText("moved marker 1")

    await expect(popup).toBeVisible()

    expect(problems).toEqual([])
  })

  test("frames markers and shapes together on the first paint", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // The parcel alone: its bounding box excludes two of the three markers. With
    // both shapes the route's box happens to enclose them all, which is why the
    // bug hid for a whole release.
    await page.goto("/?shapes=parcel")
    await mapReady(page)

    const offscreen = await page.evaluate((selector) => {
      const rover = document.querySelector(selector)._rover
      const [minX, minY, maxX, maxY] = rover.map
        .getView()
        .calculateExtent(rover.map.getSize())

      // Everything here is EPSG:3857 already — the view extent and the features
      // alike — so containment is plain arithmetic.
      return [...rover.markerLayer.entries.entries()]
        .map(([id, entry]) => {
          const [x, y] = entry.feature.getGeometry().getCoordinates()
          return { id, inside: x >= minX && x <= maxX && y >= minY && y <= maxY }
        })
        .filter((marker) => !marker.inside)
        .map((marker) => marker.id)
    }, MAP)

    expect(offscreen, "markers left outside the initial frame").toEqual([])

    expect(problems).toEqual([])
  })

  test("flies to a one-shot destination without making it state", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const centre = () =>
      page.evaluate((selector) => {
        const rover = document.querySelector(selector)._rover
        const [x, y] = rover.map.getView().getCenter()
        return { x, y, zoom: rover.map.getView().getZoom() }
      }, MAP)

    const before = await centre()

    // Paris, from a map framed on Lyon. Nothing is assigned, so this is the whole
    // round trip: push_event, the right map answering, the view animating.
    await page.getByRole("button", { name: "Fly to Paris" }).click()
    await expect(page.locator(".log")).toContainText("flew to Paris")
    await page.waitForTimeout(900)

    const after = await centre()

    expect(after.x, "the view did not move").not.toBeCloseTo(before.x, 0)
    expect(after.zoom).toBeCloseTo(12, 0)

    // The other map on the page shares the markers but was not addressed. A command
    // that reaches every hook and is not filtered by id moves both.
    const mini = await page.evaluate(
      () => document.getElementById("mini")._rover.map.getView().getCenter()[0]
    )

    expect(mini, "the second map flew too").toBeCloseTo(before.x, 0)

    // And it survives the next unrelated re-render: a command must not be undone
    // by a config attribute that never changed.
    await page.getByRole("button", { name: "Recolour the parcel" }).click()
    await expect(page.locator(".log")).toContainText("recoloured")
    await page.waitForTimeout(600)

    const later = await centre()
    expect(later.x, "an unrelated update pulled the view back").toBeCloseTo(after.x, 0)

    expect(problems).toEqual([])
  })

  test("fits to a subset on command, honouring max_zoom", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const zoom = () =>
      page.evaluate(
        (selector) => document.querySelector(selector)._rover.map.getView().getZoom(),
        MAP
      )

    const before = await zoom()

    // One marker with max_zoom: 17 lands on exactly 17 — an assertion that cannot
    // be satisfied by doing nothing, which a `>=` against the previous zoom quietly
    // was.
    await page.getByRole("button", { name: "Fit the first client" }).click()
    await expect(page.locator(".log")).toContainText("fitted to marker")
    await page.waitForTimeout(900)

    const after = await zoom()

    expect(after, `zoom ${before} -> ${after}`).toBeCloseTo(17, 0)
    expect(after).not.toBeCloseTo(before, 0)

    expect(problems).toEqual([])
  })

  test("groups a crowd, and a click drills into a group", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const state = () =>
      page.evaluate((selector) => {
        const layer = document.querySelector(selector)._rover.markerLayer
        const rendered = layer.clusterSource
          ? layer.clusterSource.getFeatures()
          : layer.source.getFeatures()

        return {
          markers: layer.source.getFeatures().length,
          rendered: rendered.length,
          clustering: layer.clustering,
          groups: rendered.filter((f) => (f.get("features") || []).length > 1).length,
          zoom: document.querySelector(selector)._rover.map.getView().getZoom(),
        }
      }, MAP)

    // Assert on the button's own label, not on the shared log: `on_move_end` writes
    // to that whenever the view settles, and racing the two fails for no reason.
    await page.getByRole("button", { name: /^Crowd:/ }).click()
    await expect(page.getByRole("button", { name: "Crowd: 240 markers" })).toBeVisible()

    const crowded = await state()
    expect(crowded.markers).toBe(243)
    expect(crowded.clustering).toBe(false)
    expect(crowded.rendered).toBe(243)

    await page.getByRole("button", { name: /^Cluster:/ }).click()
    await expect(page.getByRole("button", { name: "Cluster: on" })).toBeVisible()

    const grouped = await state()
    expect(grouped.clustering).toBe(true)
    expect(grouped.markers, "clustering rebuilt the markers").toBe(243)
    // The point of the feature: far fewer things drawn than there are markers.
    expect(grouped.rendered).toBeLessThan(crowded.rendered)
    expect(grouped.groups).toBeGreaterThan(0)

    // A click on a group must drill in, or a cluster is a dead end: you can see that
    // twelve things are there with no way to reach them.
    await page.locator(CANVAS).click({ position: await clusterPixel(page, MAP) })
    await expect(page.locator(".cluster-log")).toContainText("cluster of")
    await page.waitForTimeout(700)

    const drilled = (await state()).zoom
    expect(drilled, "the click did not zoom into the group").toBeGreaterThan(grouped.zoom)

    expect(problems).toEqual([])
  })

  test("drilling into a group never zooms out", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    // Two markers ~20m apart, clustered, seen from zoom 18: ~33px apart, inside the
    // default clustering distance, with the view already past the marker-only cap of
    // 16. `View#fit` treats maxZoom as a resolution *floor*, so passing that cap here
    // used to animate 18 → 16, where the pair is closer in pixels than before and
    // stays one group. Clicks then did nothing at all — the dead end zoom_on_click
    // exists to prevent.
    await page.getByRole("button", { name: "Two in a yard" }).click()
    await expect(page.locator(".log")).toContainText("two vans in a yard")
    await page.waitForTimeout(500)

    const zoom = () =>
      page.evaluate(
        (selector) => document.querySelector(selector)._rover.map.getView().getZoom(),
        MAP
      )

    const before = await zoom()
    expect(before, "the yard setup did not reach zoom 18").toBeCloseTo(18, 0)

    // No conditional: if the two vans are not grouped, the setup is wrong and this
    // test must say so rather than skip itself.
    const group = await clusterPixel(page, MAP)

    await page.locator(CANVAS).click({ position: group })
    await page.waitForTimeout(800)

    const after = await zoom()
    expect(after, `zoom went backwards from ${before} to ${after}`).toBeGreaterThanOrEqual(
      before - 0.01
    )

    expect(problems).toEqual([])
  })

  test("a click on a group dismisses an open popup", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    await page.getByRole("button", { name: /^Crowd:/ }).click()
    await expect(page.getByRole("button", { name: "Crowd: 240 markers" })).toBeVisible()
    // Twice, to reach `zoom_on_click: false`. With the zoom, the drill-in makes the
    // clusters recompute and the popup closes as a side effect — which masks whether
    // dismissing it was ever deliberate. Without the zoom, nothing moves, and the
    // explicit dismissal is the only thing that can close it.
    await page.getByRole("button", { name: /^Cluster:/ }).click()
    await page.getByRole("button", { name: /^Cluster:/ }).click()
    await expect(page.getByRole("button", { name: "Cluster: on, no zoom" })).toBeVisible()

    // A marker alone in its group is drawn as its own pin, so it still has a popup.
    const solo = await soloPixel(page, MAP)
    await page.locator(CANVAS).click({ position: { x: solo.x, y: solo.y } })

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:${solo.id}"]`)
    await expect(popup).toBeVisible()

    // Clicking a group claims the click. Without dismissing the popup it would stay
    // anchored to a marker while the view animates somewhere else entirely.
    //
    // Well clear of the open popup: it sits above its marker with pointer events, so
    // a group underneath it is unclickable and the test would time out rather than
    // fail for a reason worth reading.
    const group = await clusterPixel(page, MAP, { x: solo.x, y: solo.y, radius: 220 })

    await page.locator(CANVAS).click({ position: group })
    await expect(popup).toBeHidden()

    expect(problems).toEqual([])
  })

  test("closes a popup when its marker becomes part of a group", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)

    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(popup).toBeVisible()

    // Grouped, the marker has no rendered feature of its own — its pin is drawn at
    // the group's centre. Leaving the popup open would point it at empty space.
    await page.getByRole("button", { name: /^Crowd:/ }).click()
    await expect(page.getByRole("button", { name: "Crowd: 240 markers" })).toBeVisible()
    await page.getByRole("button", { name: /^Cluster:/ }).click()
    await expect(page.getByRole("button", { name: "Cluster: on" })).toBeVisible()

    await expect(popup).toBeHidden()

    expect(problems).toEqual([])
  })

  test("does not yank the view when a marker moves", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const before = await page.evaluate(
      (selector) => document.querySelector(selector)._rover.map.getView().getZoom(),
      MAP
    )

    // 0.1 animated to the derived centre at the derived zoom on every marker
    // update, landing on a world view with no way back.
    await page.getByRole("button", { name: "Move the first one" }).click()
    await expect(page.locator(".log")).toContainText("moved marker 1")
    await page.waitForTimeout(600)

    const after = await page.evaluate(
      (selector) => document.querySelector(selector)._rover.map.getView().getZoom(),
      MAP
    )

    expect(after, `zoom went from ${before} to ${after}`).toBeCloseTo(before, 1)

    expect(problems).toEqual([])
  })

  test("drags an editable shape's vertex and reports the edited geometry", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=parcel")
    await mapReady(page)

    const box = await page.locator(CANVAS).boundingBox()
    const before = await shapeVertexPixel(page, MAP, "parcel")
    expect(before).not.toBeNull()

    const start = { x: box.x + before.x, y: box.y + before.y }
    const end = { x: start.x + 24, y: start.y - 18 }

    // Modify arms hit-detection on hover, before the pointer goes down — skip
    // the move and the drag grabs nothing.
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(end.x, end.y, { steps: 5 })
    await page.mouse.up()

    await expect(page.locator(".log")).toContainText("shape parcel edited — and the server now agrees")

    const after = await shapeVertexPixel(page, MAP, "parcel")
    expect(
      Math.hypot(after.x - before.x, after.y - before.y),
      "the vertex did not move"
    ).toBeGreaterThan(10)

    expect(problems).toEqual([])
  })

  test("a plain click on an editable shape's edge neither inserts a vertex nor edits it", async ({
    page,
  }) => {
    // Modify's default insertVertexCondition is "always": a bare click near an
    // edge (no drag) inserts a vertex there and still fires modifyend, which
    // would silently mutate geometry from what looks like a read-only click —
    // one that, on this same shape, also opens its popup via on_shape_click.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=parcel")
    await mapReady(page)

    const before = await shapeEdgeMidpointPixel(page, MAP, "parcel")
    expect(before).not.toBeNull()

    const vertexCountBefore = await page.evaluate(
      (selector) =>
        document
          .querySelector(selector)
          ._rover.shapeLayer.entries.get("parcel")
          .features[0].getGeometry()
          .getCoordinates()[0].length,
      MAP
    )

    await page.locator(CANVAS).click({ position: before })

    // The click still does its ordinary job — opening the popup — so
    // shapeClick is expected; shapeEditEnd is not.
    await expect(page.locator(`${MAP} [data-rover-popup-for="shape:parcel"]`)).toBeVisible()
    await expect(page.locator(".log")).not.toContainText("shape parcel edited")

    const vertexCountAfter = await page.evaluate(
      (selector) =>
        document
          .querySelector(selector)
          ._rover.shapeLayer.entries.get("parcel")
          .features[0].getGeometry()
          .getCoordinates()[0].length,
      MAP
    )

    expect(vertexCountAfter, "a click inserted a vertex").toBe(vertexCountBefore)

    expect(problems).toEqual([])
  })

  test("a rejected shape edit snaps back to the server's geometry", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=parcel")
    await mapReady(page)

    await page.getByRole("button", { name: /^Edits:/ }).click()
    await expect(page.getByRole("button", { name: "Edits: rejected" })).toBeVisible()

    const box = await page.locator(CANVAS).boundingBox()
    const before = await shapeVertexPixel(page, MAP, "parcel")

    const start = { x: box.x + before.x, y: box.y + before.y }
    const end = { x: start.x + 24, y: start.y - 18 }

    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(end.x, end.y, { steps: 5 })
    await page.mouse.up()

    await expect(page.locator(".log")).toContainText("rejected, snapping back")

    // The bounce back to the server's own (unedited) geometry is the load-
    // bearing behaviour: :rev alone changed, not :geometry, and only a :rev
    // the client has not already cached forces reconcile() to rebuild at all.
    const after = await shapeVertexPixel(page, MAP, "parcel")
    expect(after.x, "the vertex stayed at the dropped position").toBeCloseTo(before.x, 0)
    expect(after.y, "the vertex stayed at the dropped position").toBeCloseTo(before.y, 0)

    expect(problems).toEqual([])
  })

  test("a vertex drag overtaken by a new rev reports nothing", async ({ page }) => {
    // The server re-renders the shape while a vertex is held. The feature under
    // the drag is no longer the shape's current one; reporting it would send
    // the stale geometry back over what the server just said, and forget the
    // new rev it had only just been given. The shape translate path already
    // refuses this; the vertex edit path must too.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=parcel")
    await mapReady(page)

    const box = await page.locator(CANVAS).boundingBox()
    const before = await shapeVertexPixel(page, MAP, "parcel")
    const start = { x: box.x + before.x, y: box.y + before.y }

    // Counted on the client: the playground's log only shows its latest line,
    // so the absence of a log entry would prove nothing.
    await page.evaluate((selector) => {
      window.__edits = []
      document
        .querySelector(selector)
        ._rover.observe("shapeEditEnd", (payload) => window.__edits.push(payload.id))
    }, MAP)

    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x + 24, start.y - 18, { steps: 5 })

    // What a server render with a fresh :rev does, landing mid-drag.
    await page.evaluate((selector) => {
      const el = document.querySelector(selector)
      const shapes = JSON.parse(el.dataset.roverShapes)
      el._rover.setShapes(
        shapes.map((shape) => (shape.id === "parcel" ? { ...shape, rev: "bumped" } : shape))
      )
    }, MAP)

    await page.mouse.move(start.x + 30, start.y - 22, { steps: 2 })
    await page.mouse.up()

    expect(await page.evaluate(() => window.__edits), "the stale feature was reported").toEqual([])
    expect(
      await page.evaluate(
        (selector) => document.querySelector(selector)._rover.shapeLayer.entries.get("parcel").rev,
        MAP
      ),
      "the rev the server had just sent was forgotten"
    ).toBe("bumped")

    expect(problems).toEqual([])
  })

  test("paints a vector basemap end to end", async ({ page }) => {
    await stubTiles(page)
    await stubVectorBasemap(page)
    const problems = failOnPageErrors(page)

    // No shapes: the only thing that can paint a pixel outside the three
    // markers is the basemap itself.
    await page.goto("/?shapes=none")
    await mapReady(page)

    // ign_plan -> ign_ortho -> carto_light -> carto_dark -> carto_voyager_vector.
    // Every one of them is served from a stub or a fixture: nothing in this
    // suite leaves the machine.
    for (let clicks = 0; clicks < 4; clicks += 1) {
      await page.getByRole("button", { name: /^Tiles:/ }).click()
    }
    await expect(page.getByRole("button", { name: "Tiles: carto_voyager_vector" })).toBeVisible()

    const pixel = await emptyPixel(page)

    // `apply()` resolves progressively as the style document and the first
    // tiles are read, so this still polls — the documents are instant now, but
    // decoding a real vector tile and rendering it is not.
    await expect
      .poll(() => canvasHasPaintedPixelAt(page, MAP, pixel), { timeout: 20_000 })
      .toBe(true)

    expect(problems).toEqual([])
  })

  test("draws a polygon, and the sketch becomes a shape the server owns", async ({ page }) => {
    // The scratch layer's whole reason for existing: a feature Draw put straight
    // into ShapeLayer's source would be untracked by `entries`, so the server's
    // echo of the same shape would render a second feature beside it and the
    // polygon would appear twice. Asserting the sketch is empty afterwards is
    // what catches that.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=none")
    await mapReady(page)

    await page.getByRole("button", { name: "Draw: off" }).click()
    await expect(page.getByRole("button", { name: "Draw: polygon" })).toBeVisible()
    expect(await drawState(page)).toMatchObject({ drawing: "Polygon", shapes: 0 })

    // Three corners, then the last click again — how OpenLayers is told a
    // polygon is finished.
    await clickPath(page, [
      { x: 120, y: 120 },
      { x: 220, y: 120 },
      { x: 220, y: 200 },
      { x: 220, y: 200 },
    ])

    await expect(page.locator(".log")).toContainText(
      "drew drawn-1 (Polygon) — the sketch became a shape the server owns"
    )

    const after = await drawState(page)
    expect(after.shapes, "the drawn shape did not reach the shape layer").toBe(1)
    expect(after.sketch, "the sketch outlived the shape it became").toBe(0)
    // Still armed: the mode ends when the server says so, not when one shape is
    // finished, so tracing four parcels takes four gestures and no toolbar trips.
    expect(after.drawing).toBe("Polygon")

    expect(problems).toEqual([])
  })

  test("the map is reachable by keyboard, and its arrow keys pan it", async ({ page }) => {
    // OpenLayers ships KeyboardPan and KeyboardZoom in defaultInteractions(), and
    // both were dead: nothing focusable, and the key listener bound to a viewport
    // no one ever focuses.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const center = () =>
      page.evaluate(
        (selector) => document.querySelector(selector)._rover.map.getView().getCenter(),
        MAP
      )

    const before = await center()

    await page.locator(CANVAS).focus()
    expect(
      await page.evaluate((selector) => document.activeElement === document.querySelector(selector), CANVAS),
      "the map cannot take focus"
    ).toBe(true)

    await page.keyboard.press("ArrowDown")

    await expect
      .poll(async () => (await center())[1], { message: "the arrow key did not pan the map" })
      .not.toBe(before[1])

    expect(problems).toEqual([])
  })

  test("a click that places a vertex is not a click on the map", async ({ page }) => {
    // Every click while drawing also reaches `singleclick`. Without the guard it
    // fires on_map_click per vertex — and Popups listens for mapClick, so each
    // corner of a polygon would also dismiss whatever popup was open.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=none")
    await mapReady(page)

    await page.getByRole("button", { name: "Draw: off" }).click()
    await expect(page.getByRole("button", { name: "Draw: polygon" })).toBeVisible()

    await clickPath(page, [
      { x: 130, y: 130 },
      { x: 210, y: 130 },
    ])

    await expect(page.locator(".log")).not.toContainText("map clicked at")

    expect(problems).toEqual([])
  })

  test("Escape abandons the sketch and leaves the mode armed", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=none")
    await mapReady(page)

    await page.getByRole("button", { name: "Draw: off" }).click()
    await expect(page.getByRole("button", { name: "Draw: polygon" })).toBeVisible()

    await clickPath(page, [
      { x: 140, y: 140 },
      { x: 230, y: 140 },
      { x: 230, y: 210 },
    ])

    await page.keyboard.press("Escape")

    const afterEscape = await drawState(page)
    expect(afterEscape.sketch, "the abandoned sketch is still on the map").toBe(0)
    expect(afterEscape.shapes, "an abandoned sketch reached the server").toBe(0)
    expect(afterEscape.drawing, "Escape disarmed the mode as well").toBe("Polygon")

    // And turning the mode off leaves nothing behind.
    await page.getByRole("button", { name: "Draw: polygon" }).click()
    await page.getByRole("button", { name: "Draw: line" }).click()
    await page.getByRole("button", { name: "Draw: point" }).click()
    await expect(page.getByRole("button", { name: "Draw: off" })).toBeVisible()

    expect(await drawState(page)).toMatchObject({ drawing: null, sketch: 0 })

    expect(problems).toEqual([])
  })

  test("a marker is reachable by keyboard, and opens its own popup", async ({ page }) => {
    // Markers are painted into a canvas, so the hidden button list is the only
    // way a keyboard reaches one at all.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    await page.locator(CANVAS).focus()

    // Past the zoom controls, which sit inside the canvas and come first.
    const key = await tabTo(page, "[data-rover-focus]")
    expect(key, "no feature button in the tab order").toBe("marker:1")

    // Hidden until focused, then shown: a focus ring nobody can see is worse
    // than none.
    await expect(page.locator('[data-rover-focus="marker:1"]')).toBeVisible()

    await page.keyboard.press("Enter")

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await expect(popup).toBeVisible()
    await expect(page.locator(".log")).toContainText("marker 1")

    expect(
      await page.evaluate(() => Boolean(document.activeElement.closest(".rover-popup"))),
      "focus stayed on the button instead of following into the popup"
    ).toBe(true)

    await page.keyboard.press("Escape")

    await expect(popup).toBeHidden()
    expect(
      await page.evaluate(() => document.activeElement.dataset.roverFocus),
      "focus was dropped on the body instead of handed back"
    ).toBe("marker:1")

    expect(problems).toEqual([])
  })

  test("draws a point, the type the server asked for", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/?shapes=none")
    await mapReady(page)

    await page.getByRole("button", { name: "Draw: off" }).click()
    await page.getByRole("button", { name: "Draw: polygon" }).click()
    await page.getByRole("button", { name: "Draw: line" }).click()
    await expect(page.getByRole("button", { name: "Draw: point" })).toBeVisible()
    expect(await drawState(page)).toMatchObject({ drawing: "Point" })

    await clickPath(page, [{ x: 160, y: 160 }])

    await expect(page.locator(".log")).toContainText("drew drawn-1 (Point)")
    expect((await drawState(page)).sketch).toBe(0)

    // The server's echo of the point is a shape now, and a shape must be visible:
    // a Point has no stroke or fill to paint, so a style without an image renders
    // it as nothing at all — and hit-tests as nothing, which is how this checks.
    await expect
      .poll(() =>
        page.evaluate((sel) => {
          const rover = document.querySelector(sel)._rover
          return rover.featureAt([160, 160]).shape?.id ?? null
        }, MAP)
      )
      .toBe("drawn-1")

    expect(problems).toEqual([])
  })

  test("a pointer click is left alone by the focus handling", async ({ page }) => {
    // Only a keyboard opening moves focus. A mouse user has their attention
    // where they clicked and must not be sent anywhere.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const marker = await markerPixel(page, 1)
    await page.locator(CANVAS).click({ position: marker })

    await expect(page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)).toBeVisible()

    expect(
      await page.evaluate(() => Boolean(document.activeElement.closest(".rover-popup"))),
      "a pointer click moved focus into the popup"
    ).toBe(false)

    expect(problems).toEqual([])
  })
  test("a clustered marker is still reachable by keyboard", async ({ page }) => {
    // markerFor(featureById(id)) returns null for a marker OpenLayers has
    // grouped, so resolving the button that way made every grouped marker's tab
    // stop a silent no-op — under clustering, which is the documented answer to
    // hundreds of markers and exactly when this list matters most.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    await page.getByRole("button", { name: /^Crowd:/ }).click()
    await page.getByRole("button", { name: "Cluster: off" }).click()
    await expect(page.getByRole("button", { name: /^Cluster: on/ })).toBeVisible()

    // The premise: marker 1 has no rendered feature of its own any more.
    await expect
      .poll(() =>
        page.evaluate(
          (selector) => document.querySelector(selector)._rover.markerLayer.featureById("1"),
          MAP
        )
      )
      .toBeNull()

    await page.locator('[data-rover-focus="marker:1"]').focus()
    await page.keyboard.press("Enter")

    await expect(page.locator(".log")).toContainText("marker 1")

    // A grouped marker has no popup — the popup would point at the group's
    // centre — so focus must stay where it was rather than be dropped.
    expect(
      await page.evaluate(() => document.activeElement.dataset.roverFocus),
      "focus was dropped when no popup opened"
    ).toBe("marker:1")

    expect(problems).toEqual([])
  })
  test("locking the map takes it out of the tab order, and unlocking puts it back", async ({
    page,
  }) => {
    // The canvas is phx-update="ignore", and LiveView merges only data-* onto an
    // ignored element — so tabindex and aria-label rendered by the server are
    // written once at mount and never again. Without the client re-applying
    // them, a map that locks itself stays a focusable role="application" that
    // does nothing.
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    const tabindex = () => page.locator(CANVAS).getAttribute("tabindex")

    expect(await tabindex()).toBe("0")

    await page.getByRole("button", { name: "Interactive: on" }).click()
    await expect(page.getByRole("button", { name: "Interactive: off" })).toBeVisible()

    await expect.poll(tabindex, { message: "a locked map is still a tab stop" }).toBeNull()
    // And this map's feature buttons went with it: a locked map withholds every
    // click. Scoped to this map — the second one on the page is untouched, which
    // is the point of locking one and not the other.
    await expect(page.locator(`${MAP} [data-rover-focus]`)).toHaveCount(0)

    await page.getByRole("button", { name: "Interactive: off" }).click()
    await expect(page.getByRole("button", { name: "Interactive: on" })).toBeVisible()

    await expect
      .poll(tabindex, { message: "unlocking did not put the map back in the tab order" })
      .toBe("0")

    expect(problems).toEqual([])
  })

  test("a popup clears an icon by the icon's own height, not the pin's", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // An 80px icon anchored at its top: the image hangs *below* the coordinate,
    // so above it there is nothing to clear. A popup offset that assumed the
    // 36px pin floats 36px up in the air.
    await page.goto("/?icon=tall")
    await mapReady(page)

    const pixel = await markerPixel(page, 1)
    await page.locator(CANVAS).click({ position: pixel })

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await expect(popup).toBeVisible()

    // The icon's size is only known once it has loaded; the popup follows a frame
    // later, hence the poll. 8px is the gap a popup keeps from whatever it clears.
    await expect
      .poll(() => popup.evaluate((node) => parseFloat(node.style.top)))
      .toBeCloseTo(pixel.y - 8, 0)

    expect(problems).toEqual([])
  })

  test("loads geometry from a url, frames it, and reports a click on it", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    const requests = []
    page.on("request", (request) => {
      if (request.url().includes("parcels.geojson")) requests.push(request.url())
    })

    await page.goto("/?shapes=none&source=url")
    await mapReady(page)

    // Fetched once, by the browser, with the rev that makes it this version of
    // the file rather than whatever a cache last saw.
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0]).toContain("rev=1")

    const loaded = () =>
      page.evaluate(
        (sel) => document.querySelector(sel)._rover.urlShapeLayer.source.getFeatures().length,
        MAP
      )

    await expect.poll(loaded).toBe(4)

    // The fit that brings them into view animates, and a pixel read while it is
    // running belongs to a frame that has already moved on.
    await page.waitForTimeout(600)

    // And a click on a feature the server has never seen still reaches it,
    // carrying the id and properties the file itself declares.
    // Reported as a source click, so a handler can tell a feature from a file
    // apart from a shape it is holding before it looks the id up.
    const pixel = await sourceShapePixel(page)
    await page.locator(CANVAS).click({ position: pixel })
    await expect(page.locator(".log")).toContainText(/source shape F-0\d clicked/)

    // An open popup closes on a click that lands on the backdrop. It opens
    // nothing of its own — there is no popup for a feature the server has never
    // seen — but it is still a click on "not this popup", and it stopped being
    // a plain map click the moment it got a name of its own.
    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(popup).toBeVisible()

    await page.locator(CANVAS).click({ position: await sourceShapePixel(page) })
    await expect(popup).toBeHidden()

    // A new rev is a new request; the same rev is not.
    await page.getByRole("button", { name: /^Reload parcels/ }).click()
    await expect.poll(() => requests.length).toBe(2)
    expect(requests[1]).toContain("rev=2")

    expect(problems).toEqual([])
  })

  test("frames a document that lands on a map with nothing else to frame", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // No markers and no shapes: the map has nothing to frame at mount, so it
    // bails before claiming the one fit a map without a `center` gets. The
    // document that arrives is what claims it.
    await page.goto("/?shapes=none&markers=none&source=url")
    await mapReady(page)

    await expect
      .poll(() =>
        page.evaluate(
          (sel) => document.querySelector(sel)._rover.urlShapeLayer.source.getFeatures().length,
          MAP
        )
      )
      .toBe(4)
    await page.waitForTimeout(600)

    const framed = await page.evaluate((sel) => {
      const rover = document.querySelector(sel)._rover
      const [, , east] = rover.map.getView().calculateExtent(rover.map.getSize())
      const [, , fields] = rover.urlShapeLayer.extent

      return east >= fields
    }, MAP)

    expect(framed, "the view does not contain the geometry it fetched").toBe(true)

    expect(problems).toEqual([])
  })

  // Both maps, because the view is decided two different ways. One has markers,
  // so it framed them at mount and owes no fit; the other has nothing, so its
  // one fit is still outstanding when the flight takes off — and the flight is
  // what spends it.
  for (const [what, query] of [
    ["a framed map", "/?shapes=none&source=url"],
    ["a map that never framed anything", "/?shapes=none&markers=none&source=url"],
  ]) {
    test(`a document landing after a flight leaves ${what} where the flight put it`, async ({
      page,
    }) => {
      await stubTiles(page)
      const problems = failOnPageErrors(page)

      // The regression this exists for: the deferred fit used to bypass the table
      // that decides when a fit is owed, so it ran whatever had happened since —
      // discarding a `Rover.fly_to/4` issued while the document was downloading,
      // and giving a `fit={:once}` map the second fit `:once` rules out.
      let release
      const held = new Promise((resolve) => {
        release = resolve
      })

      await page.route("**/api/parcels.geojson**", async (route) => {
        const response = await route.fetch()
        await held
        await route.fulfill({ response })
      })

      await page.goto(query)
      await mapReady(page)

      await page.getByRole("button", { name: "Fly to Paris" }).click()
      await page.waitForTimeout(900)

      const view = () =>
        page.evaluate((sel) => {
          const map = document.querySelector(sel)._rover.map
          return { center: map.getView().getCenter(), zoom: map.getView().getZoom() }
        }, MAP)

      const flown = await view()

      release()

      await expect
        .poll(() =>
          page.evaluate(
            (sel) => document.querySelector(sel)._rover.urlShapeLayer.source.getFeatures().length,
            MAP
          )
        )
        .toBe(4)
      await page.waitForTimeout(600)

      const after = await view()

      expect(after.zoom, "the document pulled the view back off Paris").toBeCloseTo(flown.zoom, 1)
      expect(after.center[0]).toBeCloseTo(flown.center[0], 0)
      expect(after.center[1]).toBeCloseTo(flown.center[1], 0)

      expect(problems).toEqual([])
    })
  }

  test("geometry from a url is scenery until its own handler is wired", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // The map a cadastral backdrop is actually put on: `on_shape_click` wired,
    // `on_map_click` wired, a shape popup declared — and nothing wired for the
    // source. Neither of the first two is a reason to claim a click on a
    // feature the server has never seen: there is no popup to open for one and
    // no shape for the handler to look up, so claiming it would only swallow
    // the map click underneath, across the whole area the file covers.
    await page.goto("/?shapes=none&source=url&source_click=off")
    await mapReady(page)

    await expect
      .poll(() =>
        page.evaluate(
          (sel) => document.querySelector(sel)._rover.urlShapeLayer.source.getFeatures().length,
          MAP
        )
      )
      .toBe(4)
    await page.waitForTimeout(600)

    const inside = await sourceShapePixel(page)

    // Not hit-tested at all, which is where the cursor and the click below both
    // come from: `featureAt` runs on every pointermove, and this layer holds
    // more features than any other on the map.
    const tested = await page.evaluate(
      ([sel, at]) => Boolean(document.querySelector(sel)._rover.featureAt([at.x, at.y]).sourceShape),
      [MAP, inside]
    )

    expect(tested, "a backdrop nobody listens to was hit-tested anyway").toBe(false)

    // Not a target either: no pointer cursor over something a click does nothing to.
    await page.locator(CANVAS).hover({ position: inside })
    const cursor = await page.evaluate((sel) => document.querySelector(sel).style.cursor, CANVAS)
    expect(cursor).toBe("")

    await page.locator(CANVAS).click({ position: inside })
    await expect(page.locator(".log")).toContainText("map clicked at")

    expect(problems).toEqual([])
  })

  test("decluttering hides labels without hiding what they label", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // What decluttering costs is the question. OpenLayers declutters images as
    // readily as text, so the pins, the cluster circles and a point shape's dot
    // are all marked as obstacles rather than candidates — and this checks that
    // every one of them is still drawn, still hit-testable, and still reachable
    // by id, which is what the popups and the keyboard index need.
    // One hit test per marker, at the marker's own position, rather than a sweep
    // of the canvas: it asks the question directly — is this pin still there? —
    // and two hundred and forty tests fit in the timeout where thousands did not.
    const survey = () =>
      page.evaluate((sel) => {
        const rover = document.querySelector(sel)._rover
        const features = rover.markerLayer.source.getFeatures()

        const drawn = features.filter((feature) => {
          const pixel = rover.map.getPixelFromCoordinate(feature.getGeometry().getCoordinates())

          return Boolean(rover.featureAt(pixel).marker)
        })

        return {
          markers: features.length,
          drawn: drawn.length,
          reachable: [1, 2, 3].every((id) => Boolean(rover.markerLayer.featureById(id))),
          // One group for both, or each layer declutters against itself and two
          // labels that collide across layers are both drawn anyway.
          group: rover.markerLayer.layer.getDeclutter(),
          sharedGroup: rover.markerLayer.layer.getDeclutter() === rover.shapeLayer.layer.getDeclutter(),
        }
      }, MAP)

    // The crowd, because three well-spaced markers collide with nothing and a
    // declutter pass over them hides nothing either way. Two hundred and forty
    // in the same frame is where an image treated as a label disappears.
    const crowded = async (url) => {
      await page.goto(url)
      await mapReady(page)
      await page.getByRole("button", { name: "Crowd: off" }).click()
      await expect(page.locator(".log")).toContainText("crowd on")

      return survey()
    }

    const plain = await crowded("/?shapes=parcel")
    const decluttered = await crowded("/?shapes=parcel&declutter=1")

    expect(decluttered.group).toBe("rover")
    expect(decluttered.sharedGroup).toBe(true)
    expect(decluttered.reachable).toBe(true)
    // Not a marker fewer than without decluttering, and that is every one of
    // them: pins are what the labels move out of the way of.
    expect(decluttered.markers).toBe(plain.markers)
    expect(decluttered.drawn).toBe(plain.drawn)

    // The pin is still painted where the marker is, not merely hit-testable.
    const pixel = await markerPixel(page, 1)
    expect(await canvasHasPaintedPixelAt(page, MAP, pixel)).toBe(true)

    // And a group of markers still drills in: the circle and its count are
    // obstacles, so decluttering never takes a dozen markers off the map at once.
    await page.getByRole("button", { name: /^Cluster:/ }).click()
    // The button's own label is what says the round-trip landed. Scanning for a
    // group before it does finds none, which reads as a broken feature.
    await expect(page.getByRole("button", { name: "Cluster: on" })).toBeVisible()

    const group = await clusterPixel(page, MAP)
    const before = await page.evaluate(
      (sel) => document.querySelector(sel)._rover.map.getView().getZoom(),
      MAP
    )

    await page.locator(CANVAS).click({ position: group })
    await expect
      .poll(() => page.evaluate((sel) => document.querySelector(sel)._rover.map.getView().getZoom(), MAP))
      .toBeGreaterThan(before)

    expect(problems).toEqual([])
  })

  test("reads a WMTS grid out of the capabilities document", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // Registered after stubTiles, so it wins for this one URL: the capabilities
    // document is XML, and the tile stub would answer it with a PNG.
    await page.route("**://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetCapabilities**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/xml",
        headers: { "access-control-allow-origin": "*" },
        body: wmtsCapabilities({
          layer: "ORTHOIMAGERY.ORTHOPHOTOS",
          matrixSet: "PM",
          template: "https://wmts.test/tiles/{TileMatrix}/{TileCol}/{TileRow}.jpg",
        }),
      })
    )

    const tiles = []
    await page.route("**://wmts.test/**", (route) => {
      tiles.push(route.request().url())

      return route.fulfill({
        status: 200,
        contentType: "image/jpeg",
        headers: { "access-control-allow-origin": "*" },
        body: TILE,
      })
    })

    await page.goto("/?tiles=wmts")
    await mapReady(page)

    // The source exists only once the document has been fetched and parsed.
    await expect.poll(() => tiles.length).toBeGreaterThan(0)

    // The playground opens at zoom 13, and the document calls that level "13".
    expect(tiles[0]).toMatch(/^https:\/\/wmts\.test\/tiles\/13\/\d+\/\d+\.jpg$/)

    // The tile under the centre of the view, asked of the grid OpenLayers built
    // from the document, must be one of the tiles actually requested — which it
    // is not if TileCol and TileRow were filled the other way round. Over Lyon
    // the two differ by more than a thousand, so a swap cannot pass by accident.
    const centre = await page.evaluate((sel) => {
      const rover = document.querySelector(sel)._rover
      const grid = rover.basemapLayer.getSource().getTileGrid()
      const view = rover.map.getView()
      const [z, column, row] = grid.getTileCoordForCoordAndZ(view.getCenter(), 13)

      return { path: `/tiles/${z}/${column}/${row}.jpg`, column, row }
    }, MAP)

    expect(centre.column).not.toBe(centre.row)
    expect(tiles.some((url) => url.endsWith(centre.path)), `no ${centre.path} in ${tiles}`).toBe(true)

    // And Rover's attribution is on the source, not the document's own.
    const attributions = await page.evaluate((sel) => {
      const source = document.querySelector(sel)._rover.basemapLayer.getSource()
      return source.getAttributions()({})
    }, MAP)

    expect(String(attributions)).toContain("IGN-F/Géoportail")
    expect(problems).toEqual([])
  })

  test("an overlay layer draws over the basemap without replacing it", async ({ page }) => {
    const urls = await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    // Both presets are served by the Géoportail, so the layer each request
    // belongs to is the LAYER= parameter, not the host.
    const ortho = () => urls.filter((url) => url.includes("ORTHOIMAGERY"))
    const plan = () => urls.filter((url) => url.includes("PLANIGNV2"))

    // Polled: mapReady only says the hook has mounted, not that a tile has been
    // asked for yet.
    await expect.poll(() => plan().length).toBeGreaterThan(0)
    expect(ortho()).toEqual([])

    // Hold on to the basemap layer itself: an overlay must be a layer added over
    // the map, not a basemap swapped for one. Its identity says so exactly,
    // where counting its tile requests would only say so until OpenLayers
    // decided to fetch another.
    await page.evaluate((sel) => {
      window.__basemap = document.querySelector(sel)._rover.basemapLayer
    }, MAP)

    await page.getByRole("button", { name: "Overlay: off" }).click()
    await expect(page.locator(".log")).toContainText("ortho overlay on at 55%")
    await expect.poll(() => ortho().length).toBeGreaterThan(0)

    const state = await page.evaluate((sel) => {
      const rover = document.querySelector(sel)._rover
      const [entry] = rover.overlayLayers.entries

      return {
        entries: rover.overlayLayers.entries.length,
        opacity: entry.layer.getOpacity(),
        sameBasemap: rover.basemapLayer === window.__basemap,
        // Over the basemap, under everything the caller put on the map.
        overlayZ: rover.overlayLayers.layer.getZIndex(),
        basemapZ: rover.basemapLayer.getZIndex(),
        heatmapZ: rover.heatmapLayer.layer.getZIndex(),
      }
    }, MAP)

    expect(state.entries).toBe(1)
    expect(state.opacity).toBeCloseTo(0.55, 2)
    expect(state.sameBasemap, "the overlay replaced the basemap").toBe(true)
    expect(state.basemapZ).toBeLessThan(state.overlayZ)
    expect(state.overlayZ).toBeLessThan(state.heatmapZ)

    // And it goes away again, taking its layer with it.
    await page.getByRole("button", { name: "Overlay: ortho 55%" }).click()
    await expect
      .poll(() => page.evaluate((sel) => document.querySelector(sel)._rover.overlayLayers.entries.length, MAP))
      .toBe(0)

    expect(problems).toEqual([])
  })

  test("a popup follows an icon its rotation has moved", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    // The same 80px icon anchored at its top, turned by half a turn: OpenLayers
    // rotates about the anchor, so the whole image now hangs *above* the
    // coordinate rather than below it, and the popup has to clear all 80px of
    // it. An offset read off the upright image sees an anchor at the top, keeps
    // the 8px gap it would need for an icon hanging downwards, and lands the
    // popup on top of the image.
    await page.goto("/?icon=tall_flipped")
    await mapReady(page)

    const pixel = await markerPixel(page, 1)
    await page.locator(CANVAS).click({ position: pixel })

    const popup = page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)
    await expect(popup).toBeVisible()

    await expect
      .poll(() => popup.evaluate((node) => parseFloat(node.style.top)))
      .toBeCloseTo(pixel.y - 88, 0)

    expect(problems).toEqual([])
  })

  test("without :mouse_wheel_zoom the wheel leaves the zoom alone", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    const zoom = () =>
      page.evaluate((sel) => document.querySelector(sel)._rover.map.getView().getZoom(), MAP)

    // The control case first: on the default map the wheel zooms, so a wheel event
    // that reaches the map is known to have an effect the trimmed map must not show.
    await page.goto("/")
    await mapReady(page)
    const before = await zoom()

    await page.locator(CANVAS).hover({ position: await emptyPixel(page) })
    await page.mouse.wheel(0, -300)
    await expect.poll(zoom, { message: "the wheel did not zoom the default map" }).not.toBe(before)

    await page.goto("/?interactions=no_wheel")
    await mapReady(page)
    const trimmed = await zoom()

    await page.locator(CANVAS).hover({ position: await emptyPixel(page) })
    await page.mouse.wheel(0, -300)
    // A zoom animation takes a few hundred milliseconds to show; give it longer.
    await page.waitForTimeout(600)
    expect(await zoom()).toBe(trimmed)

    // Trimmed, not locked: the map is still a map.
    await page.locator(CANVAS).click({ position: await markerPixel(page, 1) })
    await expect(page.locator(`${MAP} [data-rover-popup-for="marker:1"]`)).toBeVisible()

    expect(problems).toEqual([])
  })

  test("follows a page's own theme, not only the system's", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    // The palette the container resolves, not a colour the buttons are painted:
    // a custom property changes instantly, while `.ol-control button` transitions
    // its background over 120ms. Sampling the paint means sampling an animation,
    // and a value read mid-transition is a colour no theme ever declares — which
    // is what made the first version of this test pass here and fail on CI.
    const palette = () =>
      page.evaluate(
        (sel) => getComputedStyle(document.querySelector(sel)).getPropertyValue("--rover-control-bg").trim(),
        MAP
      )
    const setTheme = (theme) =>
      page.evaluate((value) => {
        if (value) document.documentElement.dataset.theme = value
        else delete document.documentElement.dataset.theme
      }, theme)

    // Playwright's default scheme is light. A page that says dark gets dark
    // whatever the OS thinks: a Tailwind app's toggle has nowhere else to reach.
    const light = await palette()
    await setTheme("dark")
    await expect.poll(palette, { message: "data-theme=dark did not darken the map" }).not.toBe(light)
    const dark = await palette()

    // And the other way round: a user who chose light on a dark OS gets light.
    await setTheme(null)
    await page.emulateMedia({ colorScheme: "dark" })
    await expect.poll(palette, { message: "the OS preference was not honoured" }).toBe(dark)
    await setTheme("light")
    await expect.poll(palette, { message: "data-theme=light lost to the dark OS" }).toBe(light)

    // And the controls are actually painted from that property rather than from
    // a colour of their own. Polled: this one does wait out the transition.
    const paintsItsPalette = () =>
      page.evaluate((sel) => {
        const root = document.querySelector(sel)
        // Let the browser resolve the token to the same notation getComputedStyle
        // reports a background in, rather than comparing a hex to an rgb().
        const probe = document.createElement("div")
        probe.style.color = getComputedStyle(root).getPropertyValue("--rover-control-bg").trim()
        root.appendChild(probe)
        const resolved = getComputedStyle(probe).color
        probe.remove()

        return getComputedStyle(root.querySelector(".ol-zoom button")).backgroundColor === resolved
      }, MAP)

    await expect.poll(paintsItsPalette, { message: "the zoom buttons ignore --rover-control-bg" }).toBe(true)

    // And an application's own override beats every one of the four states. The
    // README promises exactly this, and it turns on the theme rules weighing one
    // class: `:not()` takes its argument's specificity, so the dark media block
    // used to weigh two and silently won on a dark OS.
    await page.addStyleTag({ content: ".rover-map { --rover-control-bg: #ff00ff; }" })

    for (const [scheme, theme] of [
      ["light", null],
      ["light", "dark"],
      ["dark", null],
      ["dark", "light"],
    ]) {
      await page.emulateMedia({ colorScheme: scheme })
      await setTheme(theme)

      await expect
        .poll(palette, { message: `the override lost on a ${scheme} OS with data-theme=${theme}` })
        .toBe("#ff00ff")
    }

    expect(problems).toEqual([])
  })

  test("tearing the map down leaves nothing of it behind", async ({ page }) => {
    await stubTiles(page)
    const problems = failOnPageErrors(page)

    await page.goto("/")
    await mapReady(page)

    // What the hook does when LiveView removes the element. Detaching the target
    // alone leaves the interactions, the tooltip overlay and the controls alive,
    // each with listeners on a source or on the document, for as long as the
    // page lives — which on a LiveView navigation is a long time.
    const remains = await page.evaluate((sel) => {
      const rover = document.querySelector(sel)._rover
      rover.destroy()

      return {
        interactions: rover.map.getInteractions().getLength(),
        overlays: rover.map.getOverlays().getLength(),
        controls: rover.map.getControls().getLength(),
      }
    }, MAP)

    expect(remains).toEqual({ interactions: 0, overlays: 0, controls: 0 })
    expect(problems).toEqual([])
  })
})

/**
 * The vector-editor gestures, on `/?select=1`: no `:drag_pan`, a selection
 * rectangle, the parcel and plank-a moving as one group, plank-b moving alone,
 * the parcel still editable by its vertices, and Space as a temporary hand.
 *
 * Who wins a press is settled by the order the interactions are added in, which
 * no unit test can see — only a real pointer on a real canvas.
 */
test.describe("vector-editor gestures", () => {
  /** A shape's extent in canvas pixels, `{left, top, right, bottom}`. */
  function shapeBox(page, id) {
    return page.evaluate(
      ([sel, shapeId]) => {
        const rover = document.querySelector(sel)._rover
        const extent = rover.shapeLayer.extentOf(String(shapeId))
        const [x1, y1] = rover.map.getPixelFromCoordinate([extent[0], extent[1]])
        const [x2, y2] = rover.map.getPixelFromCoordinate([extent[2], extent[3]])
        return {
          left: Math.min(x1, x2),
          right: Math.max(x1, x2),
          top: Math.min(y1, y2),
          bottom: Math.max(y1, y2),
        }
      },
      [MAP, id]
    )
  }

  async function interiorPixel(page, id) {
    const box = await shapeBox(page, id)
    return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 }
  }

  function centre(page) {
    return page.evaluate((sel) => document.querySelector(sel)._rover.map.getView().getCenter(), MAP)
  }

  /** A pointer drag between two canvas pixels, hovering first as a user does. */
  async function drag(page, from, to) {
    const canvas = await page.locator(CANVAS).boundingBox()
    await page.mouse.move(canvas.x + from.x, canvas.y + from.y)
    await page.mouse.down()
    await page.mouse.move(canvas.x + to.x, canvas.y + to.y, { steps: 8 })
    await page.mouse.up()
  }

  async function openSelect(page) {
    await stubTiles(page)
    await page.goto("/?select=1")
    await mapReady(page)
  }

  const log = (page) => page.locator(".log")

  /**
   * Record every `boxSelect` the map emits. The log shows only the last event,
   * and a click that also fired a zero-size rectangle would be overwritten by
   * the click a moment later. `observe`, not `on`: a recorder must not be what
   * arms the rectangle.
   */
  async function recordBoxes(page) {
    await page.evaluate((sel) => {
      window.__boxes = []
      document.querySelector(sel)._rover.observe("boxSelect", (payload) => window.__boxes.push(payload))
    }, MAP)
  }

  const boxes = (page) => page.evaluate(() => window.__boxes)

  test("a drag on the background draws a rectangle and reports what it caught", async ({
    page,
  }) => {
    const problems = failOnPageErrors(page)
    await openSelect(page)

    const a = await shapeBox(page, "plank-a")
    const b = await shapeBox(page, "plank-b")
    const before = await centre(page)

    await drag(
      page,
      { x: a.left - 8, y: Math.min(a.top, b.top) - 8 },
      { x: b.right + 8, y: Math.max(a.bottom, b.bottom) + 8 }
    )

    await expect(log(page)).toContainText("boxed shapes [plank-a, plank-b] markers [pin]")
    expect(await centre(page), "the drag panned instead").toEqual(before)

    expect(problems).toEqual([])
  })

  test("the rectangle reports shift, for the application to add to its selection", async ({
    page,
  }) => {
    await openSelect(page)
    const b = await shapeBox(page, "plank-b")

    await page.keyboard.down("Shift")
    await drag(page, { x: b.left - 8, y: b.top - 8 }, { x: b.right + 8, y: b.bottom + 8 })
    await page.keyboard.up("Shift")

    await expect(log(page)).toContainText("boxed shapes [plank-b] markers [pin] with shift")
  })

  test("a key held when the drag started counts, and so does Ctrl", async ({ page }) => {
    await openSelect(page)
    const b = await shapeBox(page, "plank-b")
    const canvas = await page.locator(CANVAS).boundingBox()

    // Shift let go a moment before the button: the user still meant it.
    await page.mouse.move(canvas.x + b.left - 8, canvas.y + b.top - 8)
    await page.keyboard.down("Shift")
    await page.mouse.down()
    await page.mouse.move(canvas.x + b.right + 8, canvas.y + b.bottom + 8, { steps: 8 })
    await page.keyboard.up("Shift")
    await page.mouse.up()
    await expect(log(page)).toContainText("boxed shapes [plank-b] markers [pin] with shift")

    await page.keyboard.down("Control")
    await drag(page, { x: b.left - 8, y: b.top - 8 }, { x: b.right + 8, y: b.bottom + 8 })
    await page.keyboard.up("Control")
    await expect(log(page)).toContainText("boxed shapes [plank-b] markers [pin] with ctrl")
  })

  test("moving a shape closes the popup it opened", async ({ page }) => {
    await openSelect(page)
    const from = await interiorPixel(page, "plank-a")

    await page.locator(CANVAS).click({ position: from })
    const popup = page.locator(`${MAP} [data-rover-popup-for="shape:plank-a"]`)
    await expect(popup).toBeVisible()

    await drag(page, from, { x: from.x + 30, y: from.y + 40 })
    await expect(log(page)).toContainText("moved shapes [parcel, plank-a]")
    await expect(popup).toBeHidden()
  })

  test("a click is still a click, not a rectangle", async ({ page }) => {
    const problems = failOnPageErrors(page)
    await openSelect(page)
    await recordBoxes(page)

    // The route is not translatable, so the press goes to the rectangle.
    const route = await page.evaluate((sel) => {
      const rover = document.querySelector(sel)._rover
      const coordinate = rover.shapeLayer.entries.get("route").features[0].getGeometry().getCoordinates()[1]
      const [x, y] = rover.map.getPixelFromCoordinate(coordinate)
      return { x, y }
    }, MAP)

    await page.locator(CANVAS).click({ position: route })
    await expect(log(page)).toContainText("shape route clicked")

    await page.locator(CANVAS).click({ position: await emptyPixel(page) })
    await expect(log(page)).toContainText("map clicked")

    // plank-a: the pin covers the middle of plank-b.
    await page.locator(CANVAS).click({ position: await interiorPixel(page, "plank-a") })
    await expect(log(page)).toContainText("shape plank-a clicked")

    expect(await boxes(page), "a click also sent a rectangle").toEqual([])
    expect(problems).toEqual([])
  })

  test("a drag that starts on a draggable marker moves the marker", async ({ page }) => {
    await openSelect(page)
    const from = await markerPixel(page, 3)

    await drag(page, from, { x: from.x + 40, y: from.y + 30 })

    await expect(log(page)).toContainText("marker 3 dragged")
  })

  test("a marker sitting on a translatable shape keeps the press", async ({ page }) => {
    await openSelect(page)
    const plank = await shapeBox(page, "plank-b")
    const from = await markerPixel(page, "pin")

    await drag(page, from, { x: from.x + 40, y: from.y + 30 })
    await page.waitForTimeout(300)

    await expect(log(page)).not.toContainText("moved shapes")
    expect(await shapeBox(page, "plank-b"), "the plank moved from under the pin").toEqual(plank)
  })

  test("a translatable shape moves with its group, and the server echo sticks", async ({
    page,
  }) => {
    const problems = failOnPageErrors(page)
    await openSelect(page)

    const before = await shapeBox(page, "plank-a")
    const lone = await shapeBox(page, "plank-b")
    const from = await interiorPixel(page, "plank-a")

    await drag(page, from, { x: from.x + 30, y: from.y + 40 })

    await expect(log(page)).toContainText("moved shapes [parcel, plank-a] — and the server now agrees")

    const after = await shapeBox(page, "plank-a")
    expect(after.left - before.left).toBeCloseTo(30, 0)
    expect(after.top - before.top).toBeCloseTo(40, 0)
    expect(await shapeBox(page, "plank-b"), "a shape outside the group moved").toEqual(lone)

    expect(problems).toEqual([])
  })

  test("on a shape both editable and translatable, a vertex reshapes", async ({ page }) => {
    await openSelect(page)
    const vertex = await shapeVertexPixel(page, MAP, "parcel")

    await drag(page, vertex, { x: vertex.x + 24, y: vertex.y - 18 })

    await expect(log(page)).toContainText("shape parcel edited")
  })

  test("on a shape both editable and translatable, an edge moves it", async ({ page }) => {
    await openSelect(page)
    const edge = await shapeEdgeMidpointPixel(page, MAP, "parcel")

    await drag(page, edge, { x: edge.x + 20, y: edge.y + 20 })

    await expect(log(page)).toContainText("moved shapes [parcel, plank-a]")
  })

  test("holding Space pans the map instead of drawing a rectangle", async ({ page }) => {
    const problems = failOnPageErrors(page)
    await openSelect(page)

    const empty = await emptyPixel(page)
    const before = await centre(page)
    const scroll = await page.evaluate(() => window.scrollY)

    const canvas = await page.locator(CANVAS).boundingBox()
    await page.mouse.move(canvas.x + empty.x, canvas.y + empty.y)
    await page.keyboard.down("Space")
    await expect(page.locator(CANVAS)).toHaveClass(/rover-map__canvas--panning/)

    await drag(page, empty, { x: empty.x + 60, y: empty.y + 40 })
    await page.keyboard.up("Space")

    await expect.poll(() => centre(page)).not.toEqual(before)
    await expect(page.locator(CANVAS)).not.toHaveClass(/rover-map__canvas--panning/)
    await expect(log(page)).not.toContainText("boxed")
    expect(await page.evaluate(() => window.scrollY), "Space scrolled the page").toBe(scroll)

    expect(problems).toEqual([])
  })

  test("holding Space while drawing pans, and puts down no vertex", async ({ page }) => {
    const problems = failOnPageErrors(page)
    await openSelect(page)
    await page.getByRole("button", { name: /^Draw:/ }).click()
    await expect(page.getByRole("button", { name: "Draw: polygon" })).toBeVisible()

    const sketching = () =>
      page.evaluate((sel) => Boolean(document.querySelector(sel)._rover.draw?.sketchFeature_), MAP)
    const empty = await emptyPixel(page)
    const canvas = await page.locator(CANVAS).boundingBox()

    // The Draw button kept the focus, and Space is a button's to press; the
    // map takes it once it has the focus itself.
    await page.locator(CANVAS).focus()
    await page.mouse.move(canvas.x + empty.x, canvas.y + empty.y)
    await page.keyboard.down("Space")
    await expect(page.locator(CANVAS)).toHaveClass(/rover-map__canvas--panning/)
    await page.mouse.down()
    await page.mouse.up()
    await page.keyboard.up("Space")
    await page.waitForTimeout(300)
    expect(await sketching(), "the hand let Draw put down a vertex").toBe(false)

    // The control: the same click without Space starts a sketch.
    await page.mouse.down()
    await page.mouse.up()
    await expect.poll(sketching).toBe(true)

    expect(problems).toEqual([])
  })

  test("losing the window mid-press lets go of the hand", async ({ page }) => {
    await openSelect(page)

    const empty = await emptyPixel(page)
    const canvas = await page.locator(CANVAS).boundingBox()
    await page.mouse.move(canvas.x + empty.x, canvas.y + empty.y)
    await page.keyboard.down("Space")
    await expect(page.locator(CANVAS)).toHaveClass(/rover-map__canvas--panning/)

    // Space released in another window: the keyup never comes here.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")))
    await expect(page.locator(CANVAS)).not.toHaveClass(/rover-map__canvas--panning/)

    const before = await centre(page)
    await drag(page, empty, { x: empty.x + 60, y: empty.y + 40 })

    await expect(log(page)).toContainText("boxed")
    expect(await centre(page)).toEqual(before)
  })

  test("Space is left alone while a button has the focus", async ({ page }) => {
    await openSelect(page)

    const empty = await emptyPixel(page)
    const canvas = await page.locator(CANVAS).boundingBox()
    await page.mouse.move(canvas.x + empty.x, canvas.y + empty.y)

    await page.getByRole("button", { name: "Add a marker" }).focus()
    await page.keyboard.press("Space")

    await expect(log(page)).toContainText("added marker")
    await expect(page.locator(CANVAS)).not.toHaveClass(/rover-map__canvas--panning/)
  })

  test("two fingers pan a map in selection mode", async ({ browser, browserName }) => {
    test.skip(browserName !== "chromium", "touch is driven through CDP")

    // A touch-capable context, as a phone would be.
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await openSelect(page)
    await recordBoxes(page)

    const empty = await emptyPixel(page)
    const canvas = await page.locator(CANVAS).boundingBox()
    const view = () =>
      page.evaluate((sel) => {
        const v = document.querySelector(sel)._rover.map.getView()
        return { center: v.getCenter(), resolution: v.getResolution() }
      }, MAP)
    const before = await view()
    const cdp = await context.newCDPSession(page)

    // Chromium moves the two fingers one after the other, so between the two
    // halves of a step PinchZoom sees a pinch. Wide apart and in small steps,
    // that wobble stays far below the pan being measured.
    const at = (dx, dy) => [
      { x: canvas.x + empty.x + dx, y: canvas.y + empty.y + dy, id: 1 },
      { x: canvas.x + empty.x + 200 + dx, y: canvas.y + empty.y + dy, id: 2 },
    ]

    // One finger lands — the selection rectangle takes it — then the second.
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at(0, 0)[0]] })
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0, 0) })
    for (let step = 1; step <= 32; step++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(step * 2, step * 1.5) })
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    await page.waitForTimeout(300)

    // The map follows the fingers: 64 px right and 48 px down puts the centre
    // 64 px west and 48 px north. Something else nudging the view — a pinch
    // settling its anchor — does not pass for a pan.
    const after = await view()
    const dx = (after.center[0] - before.center[0]) / before.resolution
    const dy = (after.center[1] - before.center[1]) / before.resolution
    expect(dx, `the centre moved ${dx.toFixed(1)} px east`).toBeLessThan(-40)
    expect(dy, `the centre moved ${dy.toFixed(1)} px north`).toBeGreaterThan(25)
    // Recorded, not read off the log: the pan's moveEnd overwrites it.
    expect(await boxes(page), "the first finger also drew a rectangle").toEqual([])

    await context.close()
  })

  test("a locked map answers none of the three", async ({ page }) => {
    await openSelect(page)
    await page.getByRole("button", { name: /^Interactive:/ }).click()
    await expect(page.getByRole("button", { name: "Interactive: off" })).toBeVisible()

    const before = await centre(page)
    const plank = await shapeBox(page, "plank-b")
    // plank-a: the pin on plank-b would keep the press whether locked or not.
    const movable = await shapeBox(page, "plank-a")
    const from = await interiorPixel(page, "plank-a")

    await drag(page, { x: plank.left - 8, y: plank.top - 8 }, { x: plank.right + 8, y: plank.bottom + 8 })
    await drag(page, from, { x: from.x + 30, y: from.y + 30 })

    const empty = await emptyPixel(page)
    const canvas = await page.locator(CANVAS).boundingBox()
    await page.mouse.move(canvas.x + empty.x, canvas.y + empty.y)
    await page.keyboard.down("Space")
    await drag(page, empty, { x: empty.x + 60, y: empty.y + 40 })
    await page.keyboard.up("Space")

    await page.waitForTimeout(400)
    await expect(log(page)).not.toContainText("boxed")
    await expect(log(page)).not.toContainText("moved shapes")
    expect(await shapeBox(page, "plank-b")).toEqual(plank)
    expect(await shapeBox(page, "plank-a")).toEqual(movable)
    expect(await centre(page)).toEqual(before)
  })

  test("with :drag_pan, a drag on the background still pans, handler or not", async ({ page }) => {
    await stubTiles(page)
    // on_box_select is wired here; :drag_pan being listed is what must win.
    await page.goto("/?select=1&pan=1")
    await mapReady(page)
    await recordBoxes(page)

    const empty = await emptyPixel(page)
    const before = await centre(page)
    await drag(page, empty, { x: empty.x + 60, y: empty.y + 40 })

    await expect.poll(() => centre(page)).not.toEqual(before)
    expect(await boxes(page), "a rectangle was drawn instead").toEqual([])
  })

  test("the rectangle follows on_box_select without a reload", async ({ page }) => {
    const problems = failOnPageErrors(page)
    await openSelect(page)
    await recordBoxes(page)

    const b = await shapeBox(page, "plank-b")
    const around = [
      { x: b.left - 8, y: b.top - 8 },
      { x: b.right + 8, y: b.bottom + 8 },
    ]

    await page.getByRole("button", { name: "Box select: on" }).click()
    await expect(page.getByRole("button", { name: "Box select: off" })).toBeVisible()
    await expect
      .poll(() => page.evaluate((sel) => Boolean(document.querySelector(sel)._rover.selectionBox), MAP))
      .toBe(false)

    await drag(page, ...around)
    await page.waitForTimeout(300)
    expect(await boxes(page), "the rectangle outlived its handler").toEqual([])

    await page.getByRole("button", { name: "Box select: off" }).click()
    await expect(page.getByRole("button", { name: "Box select: on" })).toBeVisible()

    await drag(page, ...around)
    await expect.poll(async () => (await boxes(page)).length, { message: "the rectangle did not come back" }).toBe(1)

    expect(problems).toEqual([])
  })
})
