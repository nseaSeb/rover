import Map from "ol/Map.js"
import View from "ol/View.js"
import Overlay from "ol/Overlay.js"
import TileLayer from "ol/layer/Tile.js"
import Attribution from "ol/control/Attribution.js"
import FullScreen from "ol/control/FullScreen.js"
import Rotate from "ol/control/Rotate.js"
import ScaleLine from "ol/control/ScaleLine.js"
import Zoom from "ol/control/Zoom.js"
import Kinetic from "ol/Kinetic.js"
import { never, primaryAction } from "ol/events/condition.js"
import DoubleClickZoom from "ol/interaction/DoubleClickZoom.js"
import DragPan from "ol/interaction/DragPan.js"
import DragRotate from "ol/interaction/DragRotate.js"
import DragZoom from "ol/interaction/DragZoom.js"
import Draw from "ol/interaction/Draw.js"
import KeyboardPan from "ol/interaction/KeyboardPan.js"
import KeyboardZoom from "ol/interaction/KeyboardZoom.js"
import Modify from "ol/interaction/Modify.js"
import MouseWheelZoom from "ol/interaction/MouseWheelZoom.js"
import PinchRotate from "ol/interaction/PinchRotate.js"
import PinchZoom from "ol/interaction/PinchZoom.js"
import Snap from "ol/interaction/Snap.js"
import Translate from "ol/interaction/Translate.js"
import { createEmpty, extend } from "ol/extent.js"

import { extentToBbox, project, unproject } from "./coords.js"
import { DrawLayer, drawTypeFor } from "./draw.js"
import {
  PanKey,
  SelectionBox,
  ShapeTranslate,
  boxBigEnough,
  boxModifiers,
  boxSelectArmed,
  intersectsPolygon,
  isTextEntry,
  panKeyArmed,
} from "./gestures.js"
import { HeatmapLayer } from "./heatmap.js"
import { MarkerLayer } from "./markers.js"
import { OverlayLayers } from "./overlays.js"
import { ShapeLayer, format as geoJsonFormat } from "./shapes.js"
import { buildBasemapLayer, buildTileLayer, disposeLayer } from "./tiles.js"
import { UrlShapeLayer } from "./url_shapes.js"

// Re-exported where it has always lived, so a caller reaching for it — and the
// unit suite that does — is not moved by an internal reshuffle.
export { buildBasemapLayer }
// Moved to gestures.js, where the Space bar asks the same question.
export { isTextEntry }

const HIT_TOLERANCE = 6
const ANIMATION_MS = 350
const DEFAULT_CENTER = [0, 0]
const DEFAULT_ZOOM = 2

export class RoverMap {
  constructor(element, config, push) {
    this.element = element
    this.config = normalizeConfig(config)
    this.push = push || (() => {})
    this.hasFitted = false
    // Programmatic view changes still fire `moveend`. Without this window, a
    // LiveView that assigns `center` in response to `on_move_end` would ping-pong
    // with the client forever. A time window rather than a counter: a dropped
    // callback can only ever cost us one suppressed event, never wedge the map
    // into silence.
    this.quietUntil = 0
    // Client-side subscribers, kept separate from `push`. A popup must open on a
    // marker click even when the application never wired on_marker_click — the
    // server has no part to play in it.
    //
    // Two lists, because `wants()` counts one and not the other. `listeners` is
    // the escape hatch: an application subscribing through `on()` is a reason to
    // claim a click. `observers` is Rover's own machinery — the popup layer
    // listens to every shape click to dismiss whatever is open, and counting
    // that as interest made every shape on every map a target, so a decorative
    // polygon swallowed each `on_map_click` inside it.
    this.listeners = {}
    this.observers = {}

    // What `Rover.start_drawing/3` armed, or null. Held rather than inferred from
    // the interaction, because `applyInteractions` throws every interaction away
    // and needs to know whether to arm a new one afterwards.
    this.drawing = null

    // Space held for the map (`pan_key`), and whether the pointer is over it —
    // the second decides who a Space press on the bare page belongs to.
    this.panKey = new PanKey((held) =>
      this.element.classList.toggle("rover-map__canvas--panning", held)
    )
    this.hovered = false

    this.markerLayer = new MarkerLayer()
    this.shapeLayer = new ShapeLayer()
    this.overlayLayers = new OverlayLayers()
    this.urlShapeLayer = new UrlShapeLayer({ onLoad: () => this.onUrlShapesLoaded() })
    this.drawLayer = new DrawLayer()
    this.heatmapLayer = new HeatmapLayer()
    // A placeholder occupying slot 0 until the first applyTiles() call below
    // replaces it. The basemap can be a raster ol/layer/Tile or a vector
    // ol/layer/Group — two different OL classes, not just two sources on the
    // same layer — so the slot holds whichever one the config calls for rather
    // than a layer fixed for the map's lifetime.
    this.basemapLayer = new TileLayer({ zIndex: 0, visible: false })

    this.map = new Map({
      target: element,
      // OpenLayers listens for keys on this element, and by default that is the
      // viewport it builds *inside* the target. Nothing ever focuses that, so
      // KeyboardPan and KeyboardZoom — both already in defaultInteractions() —
      // were present and unreachable. The target is the element the component
      // gives a tabindex, so a keydown on the focused map now reaches them.
      keyboardEventTarget: element,
      layers: [
        this.basemapLayer,
        this.overlayLayers.layer,
        this.heatmapLayer.layer,
        this.urlShapeLayer.layer,
        this.shapeLayer.layer,
        this.drawLayer.layer,
        this.markerLayer.layer,
      ],
      controls: buildControls(this.config),
      interactions: buildInteractions(this.config),
      view: new View({
        center: project(this.config.center[0], this.config.center[1]),
        zoom: this.config.zoom,
        minZoom: this.config.minZoom,
        maxZoom: this.config.maxZoom,
        constrainResolution: true,
      }),
    })

    this.applyTiles(this.config.tiles)
    this.overlayLayers.reconcile(this.config.layers)
    this.urlShapeLayer.reconcile(this.config.shapeSource)
    this.applyDeclutter(this.config)
    this.markerLayer.setClustering(this.config.cluster)
    this.applyAccessibility(this.config)

    this.setupTooltip()
    this.setupGestures()
    this.setupEvents()
    this.setupPanKey()
    this.observeResize()
  }

  // -- updates from the server ---------------------------------------------

  setMarkers(markers) {
    this.markerLayer.reconcile(markers)
    this.maybeFit()
  }

  setShapes(shapes) {
    this.acceptShapes(shapes)
    this.maybeFit()
  }

  setHeatmap(heatmap) {
    this.heatmapLayer.reconcile(heatmap)
    this.maybeFit()
  }

  /**
   * Load both layers and fit once.
   *
   * Calling setShapes() then setMarkers() fits twice, and the second fit is a
   * no-op: the first one already set `hasFitted`, so with the default
   * `fit: "once"` the markers never entered the initial framing at all. Anything
   * outside the shapes' bounding box was simply off-screen, for good. The mount
   * path and any update touching both layers go through here instead.
   */
  setContent({ markers, shapes, heatmap }) {
    if (heatmap !== undefined) this.heatmapLayer.reconcile(heatmap)
    if (shapes !== undefined) this.acceptShapes(shapes)
    if (markers !== undefined) this.markerLayer.reconcile(markers)
    this.maybeFit()
  }

  /**
   * Take a shape list from the server, and drop whatever was sketched.
   *
   * The two happen in one synchronous call, so when this is the update carrying
   * the drawn shape the swap from pending sketch to real tracked shape is
   * invisible — there is no frame in which the map shows both or neither.
   *
   * The clear is unconditional, which is the trade: any `:shapes` update drops a
   * finished sketch, including one that arrived from somewhere else — a PubSub
   * broadcast landing between `drawEnd` and the server's echo blanks the polygon
   * until the round trip completes. Recognising *which* update carries the drawn
   * shape would need an identity the client does not have, since assigning one is
   * the whole thing the server does with a `drawEnd`. An unconditional clear is
   * also what cleans up after a sketch the server refused.
   */
  acceptShapes(shapes) {
    this.drawLayer.clear()
    this.shapeLayer.reconcile(shapes)
  }

  setConfig(config) {
    const previous = this.config
    const next = normalizeConfig(config)
    this.config = next

    if (shouldRecenter(previous, next)) this.animateTo(next.center, next.zoom)

    if (changed(previous.tiles, next.tiles)) this.applyTiles(next.tiles)

    if (changed(previous.layers, next.layers)) this.overlayLayers.reconcile(next.layers)

    if (changed(previous.shapeSource, next.shapeSource)) {
      this.urlShapeLayer.reconcile(next.shapeSource)
    }

    // Controls and interactions were built once at mount. A map that locks
    // itself while a form is saving, or that turns on the scale line, needs them
    // rebuilt — otherwise the attribute change reaches the client and does
    // nothing at all.
    if (changed(previous.controls, next.controls) || previous.interactive !== next.interactive) {
      this.applyControls(next)
    }

    // The selection rectangle and the Space hand are armed by more than
    // `interactions`: whether anything wants `boxSelect`, and `panKey`.
    if (
      previous.interactive !== next.interactive ||
      changed(previous.interactions, next.interactions) ||
      this.boxArmed(previous) !== this.boxArmed(next) ||
      previous.panKey !== next.panKey
    ) {
      this.applyInteractions(next)
    }

    if (previous.interactive !== next.interactive || previous.label !== next.label) {
      this.applyAccessibility(next)
    }

    if (changed(previous.cluster, next.cluster)) this.markerLayer.setClustering(next.cluster)

    if (previous.declutter !== next.declutter) this.applyDeclutter(next)

    const view = this.map.getView()
    if (previous.minZoom !== next.minZoom) view.setMinZoom(next.minZoom ?? 0)
    if (previous.maxZoom !== next.maxZoom) view.setMaxZoom(next.maxZoom ?? 28)
  }

  /**
   * Hide labels that would overlap, or stop hiding them.
   *
   * One group name for both layers, because two layers decluttering separately
   * declutter against themselves: a shape's label and a marker's would each
   * survive its own layer and still be drawn over each other. Sharing the name
   * puts them in one collision pass, which is the only arrangement that reads
   * correctly — and, for the same reason, makes the two layers paint in that
   * pass together, after every other layer.
   */
  applyDeclutter(config) {
    const group = config.declutter ? "rover" : false

    this.markerLayer.layer.setDeclutter(group)
    this.shapeLayer.layer.setDeclutter(group)
  }

  animateTo(center, zoom) {
    this.beQuiet(ANIMATION_MS)
    this.map.getView().animate({ center: project(center[0], center[1]), zoom, duration: ANIMATION_MS })
  }

  /**
   * A one-shot move, from `Rover.fly_to/4`.
   *
   * Sets `hasFitted`, because the view has been decided and no fit is owed: on
   * a map with nothing to frame at mount the initial fit is still outstanding,
   * and content arriving after the flight would otherwise spend it by pulling
   * the view back. `config` is left alone — nothing about what the server is
   * rendering has changed, and `fit={true}` still means every change refits.
   */
  flyTo({ center, zoom, duration }) {
    const ms = duration ?? ANIMATION_MS
    this.hasFitted = true
    this.beQuiet(ms)

    this.map.getView().animate({
      center: project(center[0], center[1]),
      // `undefined` leaves the zoom alone, which is what omitting :zoom means.
      zoom: typeof zoom === "number" ? zoom : undefined,
      duration: ms,
    })
  }

  /** A one-shot fit, from `Rover.fit_to/4`. It decides the view, like `flyTo`. */
  fitTo({ bbox, padding, maxZoom, duration }) {
    const [south, west, north, east] = bbox
    const [minX, minY] = project(south, west)
    const [maxX, maxY] = project(north, east)

    const ms = duration ?? ANIMATION_MS
    const pad = padding ?? 48
    this.hasFitted = true
    this.beQuiet(ms)

    this.map.getView().fit([minX, minY, maxX, maxY], {
      size: this.map.getSize(),
      padding: [pad, pad, pad, pad],
      maxZoom,
      duration: ms,
    })
  }

  /**
   * A document has arrived. It is content like any other.
   *
   * `shouldFit` decides, with no exception made for having arrived late. A map
   * that had nothing to frame at mount bailed before claiming its one fit, so
   * the document gets it; a map already framed keeps the view it has, which is
   * what `:once` means and what `Rover.fly_to/4` relies on — this ran after a
   * flight, and a forced fit here discarded it.
   *
   * An empty document frames nothing and, because `maybeFit` bails before
   * marking anything, leaves the next one that brings geometry free to frame.
   */
  onUrlShapesLoaded() {
    this.maybeFit()
  }

  maybeFit() {
    if (!shouldFit({ hasFitted: this.hasFitted, ...this.config })) return

    const extent = this.contentExtent
    if (!extent || !Number.isFinite(extent[0])) return

    // The very first fit happens as the map appears, so it should be instant;
    // later ones are a change the user is watching, so they animate.
    const duration = this.hasFitted ? ANIMATION_MS : 0
    this.hasFitted = true
    this.beQuiet(duration)

    const padding = this.config.fitPadding ?? 48
    this.map.getView().fit(extent, {
      size: this.map.getSize(),
      padding: [padding, padding, padding, padding],
      // Geometry is geometry wherever it came from: the marker-only ceiling
      // would frame a single parcel loaded by URL as a speck.
      maxZoom: fitMaxZoom(
        this.config,
        Boolean(this.shapeLayer.extent) || Boolean(this.urlShapeLayer.extent)
      ),
      duration,
    })
  }

  // Every layer that carries content: a heat field alone, or a parcel outline with
  // no pin on it, still frames.
  get contentExtent() {
    const extents = [
      this.heatmapLayer.extent,
      this.urlShapeLayer.extent,
      this.shapeLayer.extent,
      this.markerLayer.extent,
    ].filter(Boolean)

    if (extents.length === 0) return null
    if (extents.length === 1) return extents[0]

    const union = createEmpty()
    extents.forEach((extent) => extend(union, extent))
    return union
  }

  beQuiet(duration) {
    this.quietUntil = now() + duration + 120
  }

  /**
   * Builds whichever layer type the resolved config calls for and swaps it into
   * slot 0 of the map's layer array, replacing whatever basemap was there before.
   *
   * A vector style is applied to the group asynchronously (`ol-mapbox-style`'s
   * `apply()` resolves once the style, sprite and first tiles have loaded), so
   * the group is inserted into the map immediately and populates progressively
   * as that promise resolves — the same way a raster `XYZ` layer already renders
   * tile by tile as they arrive.
   */
  applyTiles(tiles) {
    const next = buildTileLayer(tiles)
    next.setZIndex(0)

    const layers = this.map.getLayers()
    layers.remove(this.basemapLayer)
    // Not `dispose()`: a vector basemap is a group, and disposing one leaves
    // every layer ol-mapbox-style put inside it running.
    disposeLayer(this.basemapLayer)
    layers.insertAt(0, next)
    this.basemapLayer = next
  }

  applyControls(config) {
    const controls = this.map.getControls()
    controls.clear()
    buildControls(config).forEach((control) => controls.push(control))
  }

  applyInteractions(config) {
    const interactions = this.map.getInteractions()
    interactions.clear()
    buildInteractions(config).forEach((interaction) => interactions.push(interaction))

    // Modify.setMap (called when interactions.clear() drops it) tears down its
    // vertex overlay but not the ADDFEATURE/REMOVEFEATURE listeners it put on
    // shapeLayer.source — only dispose() does, via disposeInternal(). Skipping
    // this leaks one Modify's worth of listeners every time interactive toggles.
    if (this.modify) this.modify.dispose()
    this.modify = null
    this.translate = null
    this.shapeTranslate = null
    this.selectionBox = null
    this.twoFingerPan = null
    this.spacePan = null
    this.setupGestures()

    if (!panKeyArmed(config)) this.panKey.reset()

    // Draw and Snap went out with the rest, and need disposing for the same
    // reason Modify above does. A map that has just been locked is a picture, so
    // stopDrawing() below cancels an armed drawing outright rather than
    // remembering it across the toggle.
    //
    // The re-arm matters on two paths. A caller driving `setConfig` from
    // JavaScript can turn an unset `interactive` into `true` with the mode still
    // on; and since `interactions` became an attribute, a re-render that changes
    // it runs this while a drawing is armed. The mode survives that, the sketch
    // in progress does not — the same trade `applyShapes` makes, and for the
    // same reason: there is no way to hand an unfinished sketch to a new Draw.
    // A map that arms drawing from a form whose other fields rewrite
    // `interactions` should stop the mode before it does.
    const type = this.drawing && this.drawing.type
    this.stopDrawing()
    if (type && config.interactive !== false) this.armDrawing(type)
  }

  // -- drawing --------------------------------------------------------------

  /**
   * Arm the map for drawing, from `Rover.start_drawing/3`.
   *
   * A locked map refuses: `interactive={false}` withholds every other pointer
   * gesture, and a drawing mode is the largest of them.
   */
  startDrawing({ type }) {
    if (this.config.interactive === false) return

    const geometryType = drawTypeFor(type)

    if (!geometryType) {
      console.error(`[rover] cannot draw ${JSON.stringify(type)} — expected Point, LineString or Polygon`)
      return
    }

    // Re-arming with a different type replaces the mode rather than stacking a
    // second Draw beside the first, which would put two vertices down per click.
    this.stopDrawing()
    this.armDrawing(geometryType)
  }

  armDrawing(type) {
    this.drawing = { type }

    // Nothing is listening, so every finished sketch will sit in the scratch
    // layer forever: `acceptShapes` is the only thing that clears it, and it runs
    // on a `:shapes` update that can now never come. Say so rather than let the
    // map fill up with dashed phantoms.
    if (!this.wants("drawEnd")) {
      console.error("[rover] drawing was armed with no on_draw_end handler — the shape drawn will go nowhere")
    }

    this.draw = new Draw({ source: this.drawLayer.source, type })

    this.draw.on("drawend", (event) => {
      // Same precision as an edited shape, for the same reason: about a
      // centimetre, rather than the ~15 significant digits a raw Mercator round
      // trip produces.
      const geometry = geoJsonFormat.writeGeometryObject(event.feature.getGeometry(), {
        decimals: 7,
      })

      // No id: the shape does not exist yet, and identity is the server's to
      // assign when it turns this into a `Rover.Shape`.
      this.emit("drawEnd", { type: geometry.type, geometry })
    })

    this.addBelowHand(this.draw)

    // Snap last. OpenLayers runs interactions in reverse-add order, so this one
    // sees the pointer event before Draw does — which is the only order in which
    // it can move the point onto an existing vertex or edge. Snapping to the
    // shape layer is what lets a new parcel share a border with the one next to
    // it instead of leaving a sliver.
    this.snap = new Snap({ source: this.shapeLayer.source, pixelTolerance: HIT_TOLERANCE })
    this.addBelowHand(this.snap)

    // Escape abandons the sketch in progress without disarming the mode, the way
    // it does in every drawing tool. The server is not told: it armed a mode, and
    // the mode is still armed.
    // Bound to the document, the way a drawing tool binds it — a sketch is
    // abandoned from wherever the pointer happens to be. The one Escape that is
    // plainly not aimed at the map is the one dismissing what the user is typing
    // into.
    this.onDrawKeydown = (event) => {
      if (event.key !== "Escape" || !this.draw) return
      if (isTextEntry(event.target)) return

      this.draw.abortDrawing()
    }
    document.addEventListener("keydown", this.onDrawKeydown)

    this.element.classList.add("rover-map__canvas--drawing")
  }

  /**
   * Add an interaction on top of the stack but under the Space hand, which
   * must keep the last word: a press meant to pan must not also put down a
   * vertex. Inserted rather than re-adding the hand above, which cannot be
   * done mid-drag — removing a DragPan then skips its pointerup, and the view
   * stays flagged as interacting.
   */
  addBelowHand(interaction) {
    const interactions = this.map.getInteractions()
    const at = this.spacePan ? interactions.getArray().indexOf(this.spacePan) : -1

    if (at >= 0) {
      interactions.insertAt(at, interaction)
    } else {
      interactions.push(interaction)
    }
  }

  /** Disarm, from `Rover.stop_drawing/2` — and discard the sketch with the mode. */
  stopDrawing() {
    if (this.draw) {
      this.map.removeInteraction(this.draw)
      this.draw.dispose()
      this.draw = null
    }

    if (this.snap) {
      this.map.removeInteraction(this.snap)
      this.snap.dispose()
      this.snap = null
    }

    if (this.onDrawKeydown) {
      document.removeEventListener("keydown", this.onDrawKeydown)
      this.onDrawKeydown = null
    }

    this.drawLayer.clear()
    this.drawing = null
    this.element.classList.remove("rover-map__canvas--drawing")
  }

  /**
   * The map element's accessible name, and whether it is in the tab order.
   *
   * Applied from here rather than left to the server's markup, because the
   * element is `phx-update="ignore"` — and LiveView merges only `data-*`
   * attributes onto an ignored element (`mergeAttrs`, `isIgnored`). The server's
   * rendering is the first paint; every change after it has to come through the
   * config, or a map that locks itself stays a focusable `role="application"`
   * nobody can do anything with.
   */
  applyAccessibility(config) {
    if (config.label) this.element.setAttribute("aria-label", config.label)

    if (config.interactive === false) {
      this.element.removeAttribute("tabindex")
    } else {
      this.element.setAttribute("tabindex", "0")
    }
  }

  // -- interaction ----------------------------------------------------------

  setupTooltip() {
    this.tooltipEl = document.createElement("div")
    this.tooltipEl.className = "rover-tooltip"
    this.tooltipEl.hidden = true

    this.tooltip = new Overlay({
      element: this.tooltipEl,
      offset: [0, -14],
      positioning: "bottom-center",
      stopEvent: false,
    })
    this.map.addOverlay(this.tooltip)
  }

  showTooltip(marker, coordinate) {
    const text = marker.tooltip || marker.label
    if (!text) return this.hideTooltip()

    this.tooltipEl.textContent = text
    this.tooltipEl.hidden = false
    this.tooltip.setPosition(coordinate)
  }

  hideTooltip() {
    this.tooltipEl.hidden = true
    this.tooltip.setPosition(undefined)
  }

  /**
   * Every pointer gesture Rover adds on top of `interactions`, in the order
   * that settles who wins a press. OpenLayers offers an event to the most
   * recently added interaction first, and one that claims the press keeps it
   * from the rest. So, from the last word to the first:
   *
   * 1. the Space hand — it beats everything while Space is held;
   * 2. dragging a `draggable` marker;
   * 3. reshaping an `editable` shape by a vertex;
   * 4. moving a `translatable` shape;
   * 5. the selection rectangle on the background;
   * 6. the configured gestures (`interactions`).
   *
   * Draw and Snap, when a drawing is armed, are added after all of these and
   * sit just under the Space hand — see `armDrawing`.
   */
  setupGestures() {
    this.setupSelection()
    this.setupShapeTranslate()
    this.setupEditing()
    this.setupDragging()
    this.setupSpacePan()
  }

  /** Would `config` arm the selection rectangle on this map? */
  boxArmed(config) {
    return boxSelectArmed(config, gesturesFor(config), (name) =>
      wantsEvent(config, this.listeners, name)
    )
  }

  setupSelection() {
    if (!this.boxArmed(this.config)) return

    // Without `:drag_pan`, nothing moves the map with one finger, PinchZoom
    // only zooms, and a phone has no Space bar. Two fingers pan, so a map in
    // selection mode can still be moved on a touch screen.
    const twoFingerPan = new DragPan({
      condition: () => twoFingerPan.targetPointers.length > 1,
    })
    this.twoFingerPan = twoFingerPan
    this.map.addInteraction(twoFingerPan)

    this.selectionBox = new SelectionBox({
      className: "rover-map__box",
      condition: (event) => primaryAction(event) && !this.drawing && !this.panKey.held,
      boxEndCondition: (_event, startPixel, endPixel) => boxBigEnough(startPixel, endPixel),
    })

    this.selectionBox.on("boxstart", (event) => {
      this.boxStartKeys = event.mapBrowserEvent?.originalEvent || null
    })
    this.selectionBox.on("boxend", (event) => this.emitBoxSelect(event))
    this.map.addInteraction(this.selectionBox)
  }

  emitBoxSelect(event) {
    const polygon = this.selectionBox.getGeometry()
    if (!polygon) return

    // The rectangle as drawn, in view projection: a rotated view makes it a
    // rotated polygon, which its bounding box would misrepresent.
    const ring = polygon.getCoordinates()[0]

    const ids = []
    for (const entry of this.shapeLayer.entries.values()) {
      if (entry.features.some((feature) => intersectsPolygon(feature.getGeometry(), ring))) {
        ids.push(entry.shape.id)
      }
    }

    // The markers themselves, not what the clusterer drew: a group straddling
    // the edge is split into the members inside and those outside.
    const markerIds = []
    for (const entry of this.markerLayer.entries.values()) {
      if (intersectsPolygon(entry.feature.getGeometry(), ring)) markerIds.push(entry.marker.id)
    }

    this.emit("boxSelect", {
      ids,
      marker_ids: markerIds,
      geometry: geoJsonFormat.writeGeometryObject(polygon, { decimals: 7 }),
      modifiers: boxModifiers(this.boxStartKeys, event.mapBrowserEvent?.originalEvent),
    })
  }

  setupShapeTranslate() {
    if (this.config.interactive === false) return

    const canvas = this.element

    this.shapeTranslate = new ShapeTranslate({
      hit: (pixel) => this.translatableAt(pixel),
      group: (feature) => this.shapeLayer.translateGroup(feature),
      enabled: () => !this.drawing && !this.panKey.held,
      onStart: () => canvas.classList.add("rover-map__canvas--translating"),
      onFinish: () => canvas.classList.remove("rover-map__canvas--translating"),
      // Client-side only — no server event by that name — so the popup layer
      // can close a popup pointing at where the shape no longer is.
      onMove: (features) =>
        this.emit("shapeTranslateStart", {
          ids: features.map((feature) => this.shapeLayer.shapeFor(feature)?.id),
        }),
      onEnd: ({ features, from, to }) => this.emitShapeTranslate(features, from, to),
    })

    this.map.addInteraction(this.shapeTranslate)
  }

  // `hit` is the featureAt() answer for this pixel when the caller already has
  // it, which spares a second hit test on every pointer move.
  translatableAt(pixel, hit = null) {
    // Every press on every interactive map comes through here; most maps have
    // nothing to move, and need not pay for a hit test to learn it.
    if (!this.shapeLayer.hasTranslatable()) return null

    // Markers and clusters win ties, as they do for clicks: a pin sitting on a
    // movable shape is pressed, not the shape under it.
    const { marker, cluster } = hit ?? this.featureAt(pixel)
    if (marker || cluster) return null

    let found = null

    this.map.forEachFeatureAtPixel(
      pixel,
      (feature) => {
        if (this.shapeLayer.isTranslatable(feature)) found = feature
        return Boolean(found)
      },
      {
        layerFilter: (layer) => layer === this.shapeLayer.layer,
        hitTolerance: HIT_TOLERANCE,
      }
    )

    return found
  }

  emitShapeTranslate(features, from, to) {
    const ids = []
    const geometries = {}
    const properties = {}
    const data = {}

    features.forEach((feature) => {
      const shape = this.shapeLayer.shapeFor(feature)
      if (!shape || !this.shapeLayer.isCurrent(feature)) return

      // As after an edit: the geometry no longer matches the rev the server last
      // sent, and its next payload must be applied whatever it decided.
      this.shapeLayer.forgetRev(feature)

      ids.push(shape.id)
      geometries[shape.id] = geoJsonFormat.writeGeometryObject(feature.getGeometry(), {
        decimals: 7,
      })
      // As in shapeEditEnd: the bare geometry drops the `properties` a Feature
      // carried, and merging it back into `:geometry` would lose them.
      properties[shape.id] = this.shapeLayer.propertiesFor(feature)
      data[shape.id] = shape.data ?? null
    })

    if (ids.length === 0) return

    this.emit("shapeTranslateEnd", {
      ids,
      geometries,
      from: unproject(from),
      to: unproject(to),
      properties,
      data,
    })
  }

  setupSpacePan() {
    if (!panKeyArmed(this.config)) return

    // One DragPan gated on the key — not one added on keydown and removed on
    // keyup. Removing a DragPan mid-drag skips its
    // pointerup, which is what ends the view's "interacting" state; the shapes
    // layer does not redraw while that lasts. The condition is read on the
    // press only, so letting go of Space mid-drag finishes the drag cleanly.
    this.spacePan = new DragPan({
      condition: (event) => this.panKey.held && primaryAction(event),
      kinetic: new Kinetic(-0.005, 0.05, 100),
    })
    // DragPan lets a press it took carry on to the interactions below it. This
    // one is the hand that overrides them: a marker, a vertex or a shape under
    // the pointer must not also start moving.
    this.spacePan.stopDown = (handled) => handled
    this.map.addInteraction(this.spacePan)
  }

  setupPanKey() {
    const context = () => ({
      armed: panKeyArmed(this.config),
      canvas: this.element,
      hovered: this.hovered,
      body: document.body,
    })

    this.onPanKeydown = (event) => this.panKey.keydown(event, context())
    this.onPanKeyup = (event) => this.panKey.keyup(event)
    this.onPanReset = () => this.panKey.reset()
    this.onPanVisibility = () => {
      if (document.visibilityState === "hidden") this.panKey.reset()
    }

    // The document, not the canvas: a map under the pointer takes Space while
    // the focus is nowhere in particular, and a keyup can land anywhere.
    document.addEventListener("keydown", this.onPanKeydown)
    document.addEventListener("keyup", this.onPanKeyup)
    // Space released in another window never sends its keyup here.
    window.addEventListener("blur", this.onPanReset)
    document.addEventListener("visibilitychange", this.onPanVisibility)
  }

  setupDragging() {
    if (this.config.interactive === false) return

    this.translate = new Translate({
      filter: (feature) => this.markerLayer.isDraggable(feature),
      hitTolerance: HIT_TOLERANCE,
    })

    this.translate.on("translateend", (event) => {
      event.features.forEach((feature) => {
        const marker = this.markerLayer.markerFor(feature)
        if (!marker) return

        // The geometry now disagrees with the coordinates the server sent. Forget
        // the cached hash so that the next payload — whether it accepts the drag
        // or rejects it — is applied rather than skipped as "unchanged".
        this.markerLayer.forgetGeometry(feature)

        const { lat, lon } = unproject(feature.getGeometry().getCoordinates())
        this.emit("markerDragEnd", { id: marker.id, lat, lon, data: marker.data ?? null })
      })
    })

    this.map.addInteraction(this.translate)
  }

  setupEditing() {
    if (this.config.interactive === false) return

    this.modify = new Modify({
      source: this.shapeLayer.source,
      filter: (feature) => this.shapeLayer.isEditable(feature),
      // Modify's own option, unlike Translate's hitTolerance above — same idea,
      // different name.
      pixelTolerance: HIT_TOLERANCE,
      // Off by default, this inserts a vertex whenever the pointer is merely
      // near an edge — including a single click with no drag at all, which
      // would silently add a vertex and fire shapeEditEnd from what looked
      // like a read-only click on the shape (e.g. one that also opens its
      // popup via on_shape_click). Dragging an existing vertex is this
      // feature's whole scope; inserting new ones is not.
      //
      // It is also what leaves an edge free for moving a shape that is both
      // editable and translatable: with insertion off, Modify drops its claim
      // on a press that is near an edge but not on a vertex (OpenLayers 10.11,
      // `handlePointerAtPixel_`), so the press reaches the shape translate.
      insertVertexCondition: never,
    })

    this.modify.on("modifyend", (event) => {
      event.features.forEach((feature) => {
        const shape = this.shapeLayer.shapeFor(feature)
        // As for a shape translate: a server render that replaced this feature
        // mid-drag has the last word, and the stale geometry is not reported.
        if (!shape || !this.shapeLayer.isCurrent(feature)) return

        // Same reasoning as forgetGeometry on a marker drag: the geometry now
        // disagrees with the rev the server last sent, so the next payload —
        // whether it accepts the edit or rejects it — must be applied rather
        // than skipped as "unchanged".
        this.shapeLayer.forgetRev(feature)

        // 7 decimal places is roughly a centimetre — enough precision to matter,
        // far short of the ~15 significant digits a raw Mercator round trip
        // otherwise produces.
        const geometry = geoJsonFormat.writeGeometryObject(feature.getGeometry(), {
          decimals: 7,
        })
        const properties = this.shapeLayer.propertiesFor(feature)
        this.emit("shapeEditEnd", {
          id: shape.id,
          geometry,
          properties,
          data: shape.data ?? null,
        })
      })
    })

    this.map.addInteraction(this.modify)
  }

  setupEvents() {
    this.map.on("pointermove", (event) => {
      if (this.config.interactive === false) return
      // While drawing, the pointer is a pen: a tooltip following it would cover
      // the vertex being placed, and the crosshair is the cursor that belongs.
      if (this.drawing) return this.hideTooltip()
      if (event.dragging) return this.hideTooltip()

      const { marker, cluster, markerFeature, shape, shapeFeature, sourceShape } =
        this.featureAt(event.pixel)
      const clickableShape =
        (shape && this.wants("shapeClick")) || (sourceShape && this.wants("sourceShapeClick"))
      // The same question the press will ask, so the cursor does not hide a
      // move behind scenery drawn over it. One gap: on a vertex of a shape
      // that is also editable the press reshapes, and the cursor still says
      // "move".
      const movableShape =
        !marker &&
        !cluster &&
        Boolean(shapeFeature) &&
        Boolean(this.translatableAt(event.pixel, { marker, cluster }))

      this.map.getTargetElement().style.cursor =
        marker || cluster ? "pointer" : movableShape ? "move" : clickableShape ? "pointer" : ""

      if (cluster) {
        this.hideTooltip()
      } else if (marker) {
        this.showTooltip(marker, markerFeature.getGeometry().getCoordinates())
      } else if (shape && (shape.tooltip || shape.label)) {
        // Anchored at the pointer: a route's tooltip jumping to its centroid would
        // point at nothing the user is looking at.
        this.showTooltip(shape, event.coordinate)
      } else {
        this.hideTooltip()
      }
    })

    this.map.getViewport().addEventListener("pointerenter", () => {
      this.hovered = true
    })
    this.map.getViewport().addEventListener("pointerleave", () => {
      this.hovered = false
      this.hideTooltip()
    })

    this.map.on("singleclick", (event) => {
      if (this.config.interactive === false) return
      // A click that places a vertex is not a click on anything. Every click
      // event goes, not just `mapClick`: markers, shapes and clusters are the
      // things a user traces *around*, and claiming their clicks would open a
      // popup or zoom into a group under the polygon being drawn. The mapClick
      // case is the one that bites hardest — Popups listens for it, so without
      // this every corner of a polygon also dismissed whatever was open.
      if (this.drawing) return

      const { marker, cluster, markerFeature, shape, sourceShape } = this.featureAt(event.pixel)
      const { lat, lon } = unproject(event.coordinate)

      if (cluster) {
        this.emit("clusterClick", {
          count: cluster.length,
          ids: cluster.map((member) => member.id),
          lat,
          lon,
        })

        // Zooming into a group is what a click on one means, unless the application
        // says otherwise. Without it a cluster is a dead end: you can see that
        // twelve things are there and have no way to reach them.
        if (this.config.cluster && this.config.cluster.zoomOnClick !== false) {
          this.zoomToCluster(markerFeature)
        }
      } else if (marker) {
        this.emit("markerClick", {
          id: marker.id,
          lat: marker.lat,
          lon: marker.lon,
          data: marker.data ?? null,
        })
      } else if (shape && this.wants("shapeClick")) {
        this.emit("shapeClick", { id: shape.id, lat, lon, data: shape.data ?? null })
      } else if (sourceShape && this.wants("sourceShapeClick")) {
        // Its own event, not `shapeClick`: the id is the file's, or null, and
        // looking it up among the shapes the application knows would find
        // nothing — or, worse, the wrong one.
        this.emit("sourceShapeClick", { id: sourceShape.id, lat, lon, data: sourceShape.data })
      } else {
        // A shape with no click handler is scenery, not a target. Filled polygons
        // are hit-testable across their whole interior, so claiming the click here
        // would silently swallow every mapClick inside any zone on the map.
        this.emit("mapClick", { lat, lon })
      }
    })

    this.map.on("moveend", () => {
      if (now() < this.quietUntil) return

      const view = this.map.getView()
      const center = unproject(view.getCenter())

      this.emit("moveEnd", {
        center: [center.lat, center.lon],
        zoom: round(view.getZoom(), 2),
        bbox: extentToBbox(view.calculateExtent(this.map.getSize())),
      })
    })
  }

  // Returns whichever of the three layers is under the pixel. Markers win ties:
  // they are drawn on top, and a pin sitting inside its own parcel outline should
  // answer the click. forEachFeatureAtPixel iterates topmost-first, so stopping
  // as soon as a marker is found is enough to enforce that.
  /**
   * Frame the members of a cluster, so a click drills into it.
   *
   * Two traps here, both of which turn the drill-in into the dead end it exists to
   * prevent.
   *
   * `View#fit` treats `maxZoom` as a resolution *floor*, so it clamps in both
   * directions: passing the marker-only cap of 16 while sitting at zoom 18 zooms
   * *out* to 16, where the members are closer together in pixels than before and
   * still one group. The cap here is therefore the basemap's own ceiling, and the
   * result is refused outright if it would move the view backwards.
   *
   * The members' extent is often a single point, because everything in the group is
   * at the same place. That branch steps in by two levels — again bounded by the
   * basemap, not by the view's default ceiling of 28, which would land on a blurry
   * over-zoom.
   */
  zoomToCluster(clusterFeature) {
    const members = clusterFeature.get("features") || []
    if (members.length === 0) return

    const extent = createEmpty()
    members.forEach((member) => extend(extent, member.getGeometry().getExtent()))

    const view = this.map.getView()
    const current = view.getZoom() ?? 0
    const ceiling = fitMaxZoom(this.config, true)

    if (current >= ceiling) return

    this.beQuiet(ANIMATION_MS)

    if (extent[0] === extent[2] && extent[1] === extent[3]) {
      view.animate({
        center: [extent[0], extent[1]],
        zoom: Math.min(current + 2, ceiling),
        duration: ANIMATION_MS,
      })
      return
    }

    const padding = this.config.fitPadding ?? 48
    view.fit(extent, {
      size: this.map.getSize(),
      padding: [padding, padding, padding, padding],
      maxZoom: ceiling,
      duration: ANIMATION_MS,
    })
  }

  /**
   * Do to a feature what a click on it would do, named rather than pointed at.
   *
   * The keyboard's way in. `<.map>` renders one hidden button per marker and
   * shape, carrying `marker:<id>` or `shape:<id>`; pressing one lands here, and
   * from here on it is the same path as a pointer click — the same payload to the
   * server, the same popup opened by the same subscriber.
   */
  activate(key) {
    // A locked map is a picture. The component withholds the buttons entirely,
    // so this is for the map that locks itself after they were rendered.
    if (this.config.interactive === false) return

    const target = parseFocusKey(key)
    if (!target) return

    if (target.kind === "marker") {
      // markerById, not markerFor(featureById): a marker OpenLayers has grouped
      // into a cluster has no rendered feature of its own, so featureById gives
      // null for it — and clustering is the documented answer to hundreds of
      // markers, which is exactly when a keyboard needs this list most. The
      // marker is reachable whether or not it is currently drawn on its own.
      const marker = this.markerLayer.markerById(target.id)
      if (!marker) return

      this.emit("markerClick", {
        id: marker.id,
        lat: marker.lat,
        lon: marker.lon,
        data: marker.data ?? null,
      })

      return
    }

    const entry = this.shapeLayer.entries.get(target.id)
    if (!entry || !this.wants("shapeClick")) return

    // A pointer click anchors a shape's popup where the pointer was; a keyboard
    // has no such point, so the centre of the whole shape's extent is the honest
    // answer — inside its bounding box, and where "this shape" is. Every feature,
    // not just the first: a FeatureCollection is one shape.
    const extent = this.shapeLayer.extentOf(target.id)

    // An unreadable geometry is logged and rendered as no features at all, an
    // empty one as features without geometry, and the button for either is
    // rendered anyway — the server has no way to know. There is nothing to point
    // at, so there is nothing to do.
    if (!extent) return

    const [minX, minY, maxX, maxY] = extent
    const { lat, lon } = unproject([(minX + maxX) / 2, (minY + maxY) / 2])

    this.emit("shapeClick", { id: entry.shape.id, lat, lon, data: entry.shape.data ?? null })
  }

  featureAt(pixel) {
    // A backdrop nobody listens to is not hit-tested at all. This runs on every
    // pointermove, and the layer a `shape_source` fills is the one holding the
    // most features on the map — hundreds of kilobytes of cadastre, tested
    // against every move of the cursor, for a result the click handler then
    // throws away because no handler is wired.
    const sourceShapes = this.wants("sourceShapeClick")

    let marker = null
    let shape = null
    let urlShape = null

    this.map.forEachFeatureAtPixel(
      pixel,
      (feature, layer) => {
        if (layer === this.markerLayer.layer) {
          marker = marker || feature
        } else if (layer === this.shapeLayer.layer) {
          shape = shape || feature
        } else if (sourceShapes && layer === this.urlShapeLayer.layer) {
          urlShape = urlShape || feature
        }

        // Layers come topmost first: markers, then shapes, then the URL
        // layer. Nothing lower can change the answer once a marker is found, or
        // a shape when there is no URL layer to look at, or a URL shape.
        return Boolean(marker || urlShape || (shape && !sourceShapes))
      },
      {
        layerFilter: (layer) =>
          layer === this.markerLayer.layer ||
          layer === this.shapeLayer.layer ||
          (sourceShapes && layer === this.urlShapeLayer.layer),
        hitTolerance: HIT_TOLERANCE,
      }
    )

    // Kept apart, not merged. A shape the server sent can open a popup and can
    // be claimed because one exists; one read out of a file can do neither, and
    // treating them alike made every polygon in a backdrop swallow the map
    // clicks underneath it on any map that happened to have a popup slot.
    const members = this.markerLayer.membersOf(marker)

    return {
      marker: members.length === 1 ? members[0] : null,
      cluster: members.length > 1 ? members : null,
      markerFeature: marker,
      shape: this.shapeLayer.shapeFor(shape),
      shapeFeature: shape,
      sourceShape: this.urlShapeLayer.shapeFor(urlShape),
      sourceShapeFeature: urlShape,
    }
  }

  emit(name, payload) {
    const event = (this.config.events || {})[name]
    if (event) this.push(event, payload)

    const subscribers = this.listeners[name]
    if (subscribers) subscribers.forEach((fn) => fn(payload))

    const observers = this.observers[name]
    if (observers) observers.forEach((fn) => fn(payload))
  }

  on(name, fn) {
    this.listeners[name] = this.listeners[name] || []
    this.listeners[name].push(fn)

    // A subscriber is a reason to arm the rectangle, as a server handler is.
    // Only when it would arm: with :drag_pan on, a rebuild would change nothing
    // and still throw away a sketch in progress.
    if (name === "boxSelect" && !this.selectionBox && this.boxArmed(this.config)) {
      this.applyInteractions(this.config)
    }
  }

  // Subscribe without expressing interest: called for every event like `on()`,
  // but invisible to `wants()`. For Rover's own components, which react to what
  // happens without being a reason for it to happen.
  observe(name, fn) {
    this.observers[name] = this.observers[name] || []
    this.observers[name].push(fn)
  }

  wants(name) {
    return wantsEvent(this.config, this.listeners, name)
  }

  // -- lifecycle ------------------------------------------------------------

  observeResize() {
    if (typeof ResizeObserver === "undefined") return

    // Maps inside tabs, drawers or grid layouts are routinely laid out after
    // they are mounted; OpenLayers only learns about it if we tell it.
    this.resizeObserver = new ResizeObserver(() => this.map.updateSize())
    this.resizeObserver.observe(this.element)
  }

  destroy() {
    if (this.resizeObserver) this.resizeObserver.disconnect()
    this.stopDrawing()
    // Bound to the document and the window, which map.dispose() knows nothing of.
    document.removeEventListener("keydown", this.onPanKeydown)
    document.removeEventListener("keyup", this.onPanKeyup)
    window.removeEventListener("blur", this.onPanReset)
    document.removeEventListener("visibilitychange", this.onPanVisibility)
    this.panKey.reset()
    this.markerLayer.dispose()
    this.overlayLayers.dispose()
    this.urlShapeLayer.dispose()
    this.drawLayer.dispose()
    this.shapeLayer.dispose()
    this.heatmapLayer.dispose()
    // dispose(), not just setTarget(undefined): the map's own disposeInternal
    // clears its controls, interactions and overlays. Detaching the target
    // leaves all three alive — Modify and Translate with their source listeners,
    // the tooltip overlay, and FullScreen with its document-level listener — for
    // as long as the page does, which on a LiveView navigation is a long time.
    this.map.dispose()
  }
}

// -- pure helpers ------------------------------------------------------------

/**
 * Should an incoming config move the view?
 *
 * Only when the caller actually asked for a center. When no `center` was given,
 * Rover derives one from the markers — and that value changes every time any
 * marker moves. Treating it as an instruction would animate the view (and reset
 * the zoom) behind the user's back on every marker update.
 */
export function shouldRecenter(previous, next) {
  if (next.derivedCenter) return false

  return !sameCenter(previous.center, next.center) || previous.zoom !== next.zoom
}

export function normalizeConfig(config) {
  const source = config || {}

  return {
    ...source,
    center: Array.isArray(source.center) ? source.center : DEFAULT_CENTER,
    zoom: typeof source.zoom === "number" ? source.zoom : DEFAULT_ZOOM,
  }
}

function buildControls(config) {
  const wanted = config.controls || {}
  const locked = config.interactive === false
  const controls = []

  // Zoom buttons are an interaction. Attribution is a licence obligation, and
  // the scale line is passive — both survive a locked map.
  if (!locked && wanted.zoom !== false) controls.push(new Zoom())
  if (wanted.attribution !== false) controls.push(new Attribution({ collapsible: true }))
  if (wanted.scaleLine) controls.push(new ScaleLine())
  if (!locked && wanted.fullScreen) controls.push(new FullScreen())
  if (!locked && wanted.rotate) controls.push(new Rotate())

  return controls
}

// The gestures `ol/interaction/defaults` would install, in its order — which is
// load-bearing: OpenLayers hands an event to the most recently added interaction
// first. Rover's own Modify, Translate, Draw and Snap are added after these by
// `applyInteractions`, and so are not on this list to be removed.
const GESTURE_BUILDERS = {
  dragRotate: () => new DragRotate(),
  doubleClickZoom: () => new DoubleClickZoom(),
  // The kinetic is what gives a drag its inertia; `defaults()` builds one with
  // these numbers, and a DragPan without it stops dead when the pointer lifts.
  dragPan: () => new DragPan({ kinetic: new Kinetic(-0.005, 0.05, 100) }),
  pinchRotate: () => new PinchRotate(),
  pinchZoom: () => new PinchZoom(),
  keyboardPan: () => new KeyboardPan(),
  keyboardZoom: () => new KeyboardZoom(),
  mouseWheelZoom: () => new MouseWheelZoom(),
  dragZoom: () => new DragZoom(),
}

// String keys iterate in insertion order, so the object above is the order.
const GESTURES = Object.keys(GESTURE_BUILDERS)

/**
 * Which gestures a config asks for, in ol's order: none on a locked map,
 * otherwise every gesture the config does not switch off. An absent
 * `interactions` means all of them, so a config built by hand keeps the map it
 * always had. Names rather than instances so the choice can be tested without a
 * document — DragZoom builds its box element the moment it is constructed.
 */
export function gesturesFor(config) {
  if (config.interactive === false) return []

  const wanted = config.interactions || {}

  return GESTURES.filter((name) => wanted[name] !== false)
}

export function buildInteractions(config) {
  return gesturesFor(config).map((name) => GESTURE_BUILDERS[name]())
}

/**
 * Should `maybeFit` fit, given the map's state and config?
 *
 * With no center from the caller, "put my content on screen" is the whole
 * instruction, so the first frame is always fitted — only the client knows the
 * viewport size. `fit` then governs *re*fitting.
 */
/**
 * Does anything care about this event — the server, a popup, or a client-side
 * subscriber?
 *
 * All three matter, and for different reasons. A shape with no handler and no
 * popup is scenery: it must not claim the click, or a filled polygon swallows
 * every `on_map_click` across its whole interior. A shape with a popup and no
 * handler is interactive, and the server has no part in it — which is why the
 * server says whether a `<:shape_popup>` was given (`config.shapePopup`) rather
 * than the popup layer subscribing to say so: it subscribes on every map, popup
 * or not, and for a while that made every shape a target.
 *
 * Pure, and exported: the scenery case is reached by the browser suite through
 * `?scenery=1`, but the table of who counts belongs in one place.
 */
export function wantsEvent(config, listeners, name) {
  const subscribers = (listeners || {})[name]
  // Only `shapeClick`, and by construction: a popup slot is a reason to claim a
  // click on a shape the server named, and no reason at all to claim one on a
  // feature it has never seen — there is nothing to open for that, so claiming
  // it would only swallow the map click underneath. Geometry from a
  // `shape_source` therefore has a handler of its own, `on_source_shape_click`,
  // and is scenery until somebody wires it.
  const popup = name === "shapeClick" && Boolean((config || {}).shapePopup)

  return (
    Boolean(((config || {}).events || {})[name]) ||
    popup ||
    Boolean(subscribers && subscribers.length)
  )
}

export function shouldFit({ hasFitted, derivedCenter, fit }) {
  if (!hasFitted && derivedCenter) return true
  if (!fit) return false
  if (fit === "once" && hasFitted) return false

  return true
}

/**
 * How far a fit may zoom in.
 *
 * Two markers in the same yard have a real but tiny extent, and fitting it
 * literally zooms past anything the basemap can render — a blurry over-zoomed
 * tile. So never go beyond what the tiles have, and for a marker-only extent
 * stop earlier still, at something a human would have chosen. A geometry is
 * different: a small parcel should fill the frame, not sit in it as a speck.
 */
export function fitMaxZoom(config, hasShapes) {
  const tileMax = (config.tiles && config.tiles.maxZoom) || 19

  return hasShapes ? tileMax : Math.min(tileMax, 16)
}

/**
 * Split a `marker:<id>` / `shape:<id>` focus key.
 *
 * Split on the *first* colon only: ids are application data, and a slug or a URN
 * with a colon in it would otherwise be truncated into a different marker's id —
 * or into one that does not exist.
 */
export function parseFocusKey(key) {
  if (typeof key !== "string") return null

  const at = key.indexOf(":")
  if (at < 1) return null

  const kind = key.slice(0, at)
  const id = key.slice(at + 1)

  if ((kind !== "marker" && kind !== "shape") || id === "") return null

  return { kind, id }
}

function sameCenter(a, b) {
  return Boolean(a) && Boolean(b) && a[0] === b[0] && a[1] === b[1]
}

function changed(a, b) {
  return JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)
}

function now() {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
