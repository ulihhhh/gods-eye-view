import { getRegisteredTransitFeed } from '../../data/transitFeeds.js';
import { fromDegrees, fromDegreesInto } from '../../geo/ellipsoid.js';
import {
  readFix,
  correctHeight,
  FIX_FLAGS,
  mergeHistory,
} from '../../data/contactPlayback.js';
import { createContactTrailRenderer } from '../../data/contactTrailRenderer.js';
import { approxDistanceM } from '../../data/approxDistance.js';
import { createTrackIndex, pathBetween } from '../../data/trackFollow.js';
import { transitStyleProfile } from '../../data/transitPresetStyle.js';
import {
  TERRAIN_NEED,
  TRANSIT_MODE_COLORS,
  transitRouteColorCss,
} from './policy.js';

// Final Cesium batching uses 3,152 bytes per two-lane edge.
// The 1,278-instance body plus 64 bytes/instance reserve stays below 2 MiB.
const TRAIL_VERTEX_LIMIT = 640;
const STEP_M = 25;

/** Shared prepared paths. Floors are aligned to work with Google 3D tiles. */
export function createTrails({ state, services, parts, source }) {
  /**
   * Track geometry per feed (registry `trackGeometry()`), indexed once. The
   * first segments of a feed draw straight while it loads; a feed without
   * geometry, or whose load failed, always draws straight.
   * @type {Map<string, ReturnType<typeof createTrackIndex>|'loading'|'failed'>}
   */
  const trackIndexes = new Map();
  function trackIndexFor(entry) {
    return trackIndexForFeed(entry.feedId);
  }
  function trackIndexForFeed(feedId) {
    const known = trackIndexes.get(feedId);
    if (known && typeof known === 'object') return known;
    if (known) return null;
    const feed = getRegisteredTransitFeed(feedId);
    if (typeof feed?.trackGeometry !== 'function') {
      trackIndexes.set(feedId, 'failed');
      return null;
    }
    trackIndexes.set(feedId, 'loading');
    Promise.resolve()
      .then(() => feed.trackGeometry())
      .then((lines) => {
        trackIndexes.set(feedId, createTrackIndex(lines));
        // Redraw the feed's segments along the track from the next pass.
        for (const vehicle of state._vehicles.values())
          if (vehicle.feedId === feedId) vehicle.pathSignature = null;
      })
      .catch((error) => {
        console.warn(
          `[Data:Transit] ${feedId} track geometry unavailable:`,
          error?.message || error,
        );
        trackIndexes.set(feedId, 'failed');
      });
    return null;
  }
  /**
   * The along-track path between two fixes of one vehicle, cached per
   * segment; null keeps the straight chord.
   */
  function followTrack(entry, a, b) {
    const index = trackIndexFor(entry);
    if (!index) return null;
    const key = `${a.seq}/${b.seq}`;
    entry.trackPaths ||= new Map();
    if (entry.trackPaths.has(key)) return entry.trackPaths.get(key);
    const path = pathBetween(index, a, b, entry.record?.routeId || null);
    entry.trackPaths.set(key, path);
    if (entry.trackPaths.size > 64)
      entry.trackPaths.delete(entry.trackPaths.keys().next().value);
    return path;
  }
  let historyRequest = null;
  let abortCount = 0;
  let renderer = null,
    selected = null,
    fadeTimer = null,
    revision = 0;
  function ensureRenderer() {
    if (!renderer && state._viewer)
      renderer = createContactTrailRenderer(state._viewer);
    return renderer;
  }
  function style() {
    renderer?.setStyle(
      transitStyleProfile(state._stylePreset) === 'mono'
        ? '#FFFFFF'
        : transitRouteColorCss(selected?.record) ||
            TRANSIT_MODE_COLORS[selected?.mode] ||
            TRANSIT_MODE_COLORS.unknown,
    );
  }
  function releaseSelectionGeometry(entry) {
    entry.trailSegments = [];
    entry.trailVertices = 0;
    entry.trailTruncated = false;
    entry.pathRevision = -1;
    entry.markerPathSeq = NaN;
    pruneMarkerPaths(entry, entry.sample);
  }
  function pruneMarkerPaths(entry, sample) {
    if (entry === selected || entry.markerPathSeq === sample.fromSeq) return;
    entry.markerPathSeq = sample.fromSeq;
    for (const seq of entry.displayPaths?.keys() || [])
      if (seq < sample.fromSeq) entry.displayPaths.delete(seq);
  }
  /** Runs only after reports, selection, or surface rereads. */
  function prepareEntry(entry, collect = null) {
    if (!entry.track?.count) return;
    if (entry !== selected) {
      entry.trailSegments = [];
      entry.trailVertices = 0;
    }
    const draped = entry === selected && ensureRenderer()?.diagnostics().ground;
    const paths = new Map(),
      all = [],
      a = {},
      b = {};
    let vertices = 0,
      signature = '';
    const floor = (point, need) => {
      const answer = parts.height.requestHeight(
        point.lat,
        point.lon,
        entry,
        need,
      );
      if (collect) collect(point, answer);
      return answer.height;
    };
    const onGround = parts.height.nearGround();
    // Selected active corridor gets first access to both surface budgets.
    if (collect && entry.key === state._selectedKey) {
      readFix(
        entry.track,
        Math.max(0, entry.sample.fromSeq - entry.track.baseSeq),
        a,
      );
      readFix(
        entry.track,
        Math.max(0, entry.sample.toSeq - entry.track.baseSeq),
        b,
      );
      const track = followTrack(entry, a, b);
      const n = Math.min(
        TRAIL_VERTEX_LIMIT - 1,
        Math.max(
          1,
          Math.ceil((track?.lengthM ?? approxDistanceM(a, b)) / STEP_M),
        ),
      );
      for (let i = 0; i <= n; i++)
        floor(
          track
            ? track.at(i / n)
            : {
                lat: a.lat + ((b.lat - a.lat) * i) / n,
                lon: a.lon + ((b.lon - a.lon) * i) / n,
              },
        );
    }
    // A vehicle standing on its last fix draws no segment behind it.
    const drawnFrom = Math.max(
      0,
      Math.min(
        entry.track.count - 1,
        entry.sample.fromSeq - entry.track.baseSeq,
      ),
    );
    const activeIndex = Math.min(drawnFrom, Math.max(0, entry.track.count - 2));
    // Fixes behind an unselected vehicle are kept but not drawn; above the
    // ground gate its marker is placed from the fixes alone.
    const needAt = (i, vertex) =>
      entry === selected || (i >= drawnFrom && (!vertex || onGround))
        ? TERRAIN_NEED.PATH
        : TERRAIN_NEED.HISTORY;
    for (let i = 0; i < entry.track.count; i++) {
      readFix(entry.track, i, a);
      const h = floor(a, needAt(i, false));
      if (h !== null) correctHeight(entry.track, a.seq, h);
    }
    const order = [];
    for (let i = activeIndex; i + 1 < entry.track.count; i++) order.push(i);
    if (entry === selected)
      for (let i = activeIndex - 1; i >= 0; i--) order.push(i);
    entry.trailTruncated = false;
    let markerVertices = 0;
    let markerIntervals = Math.max(0, entry.track.count - 1 - activeIndex);
    for (const i of order) {
      readFix(entry.track, i, a);
      readFix(entry.track, i + 1, b);
      const markerCorridor = i >= activeIndex;
      if (markerCorridor) markerIntervals--;
      if (a.epoch !== b.epoch || b.flags & FIX_FLAGS.BREAK) continue;
      if (entry !== selected && b.t < entry.sample.displayT) continue;
      // Rail vehicles run along their track when the feed supplies it.
      const track = followTrack(entry, a, b);
      const desired = Math.max(
        1,
        Math.ceil((track?.lengthM ?? approxDistanceM(a, b)) / STEP_M),
      );
      // Reserve endpoints for every future marker interval. Sparse reports
      // coarsen the active path instead of losing the vehicle to the body cap.
      const n = markerCorridor
        ? Math.min(
            desired,
            TRAIL_VERTEX_LIMIT - markerVertices - 2 * markerIntervals - 1,
          )
        : desired;
      const retainBody = vertices + n + 1 <= TRAIL_VERTEX_LIMIT;
      if (!retainBody || n < desired) entry.trailTruncated = true;
      if (!markerCorridor && !retainBody) continue;
      if (markerCorridor) markerVertices += n + 1;
      const positions = [],
        heights = [],
        points = [];
      let valid = true;
      for (let k = 0; k <= n; k++) {
        const fraction = k / n;
        const point = track
          ? track.at(fraction)
          : {
              lat: a.lat + (b.lat - a.lat) * fraction,
              lon: a.lon + (((b.lon - a.lon + 540) % 360) - 180) * fraction,
            };
        const h = floor(point, needAt(i, true));
        heights.push(h);
        points.push(point);
        if (h === null) {
          valid = false;
          // Ground polylines consume longitude/latitude and drape themselves.
          // Unknown floors still disqualify the marker corridor.
          positions.push(draped ? fromDegrees(point.lon, point.lat) : null);
        } else positions.push(fromDegrees(point.lon, point.lat, h));
      }
      signature += `${a.seq}/${b.seq}:${heights.join(',')};`;
      if (retainBody) vertices += n + 1;
      if (valid)
        paths.set(a.seq, {
          positions,
          toSeq: b.seq,
          // Along the track the heading turns with the curve; on a chord it
          // is the segment's own, left to the playback.
          courses: track ? pathCourses(points) : null,
        });
      if (!valid && !draped) continue;
      if (entry === selected && retainBody && approxDistanceM(a, b) > 0) {
        for (let k = 0; k < n; k++)
          all.push({
            fromSeq: a.seq,
            toSeq: b.seq,
            fromT: a.t + ((b.t - a.t) * k) / n,
            toT: a.t + ((b.t - a.t) * (k + 1)) / n,
            positions: [positions[k], positions[k + 1]],
          });
      }
    }
    const changed =
      entry.pathSignature !== signature ||
      entry.pathRevision !== entry.track.revision;
    if (changed) {
      entry.displayPaths = paths;
      entry.pathSignature = signature;
      entry.pathRevision = entry.track.revision;
      state._heightDirty.add(entry);
      if (entry === selected) {
        all.sort((a, b) => a.fromT - b.fromT);
        ensureRenderer()?.replaceHistory({
          segments: all,
          revision: ++revision,
        });
        entry.trailVertices = vertices;
        entry.trailSegments = all;
        services.render.governorRequestRender('transit-trail-history');
      }
    }
    return changed;
  }
  /** Heading (degrees from north) of each piece of a lat/lon polyline. */
  function pathCourses(points) {
    const courses = new Float64Array(Math.max(1, points.length - 1));
    for (let k = 0; k + 1 < points.length; k++) {
      const p = points[k],
        q = points[k + 1];
      courses[k] =
        ((Math.atan2(
          (q.lon - p.lon) * Math.cos((p.lat * Math.PI) / 180),
          q.lat - p.lat,
        ) *
          180) /
          Math.PI +
          360) %
        360;
    }
    return courses;
  }
  /** Allocation-free sampling of the exact path also used by the trail. */
  function samplePosition(
    entry,
    sample,
    out,
    nearGround = parts.height.nearGround(),
  ) {
    pruneMarkerPaths(entry, sample);
    // Placed by a host-supplied placement, it is drawn at the placed point,
    // at the height its own playback has reached; far above the ground, where
    // no floor is asked for, on the ellipsoid as an unplaced vehicle is.
    if (entry.placed === true) {
      const heightM = Number.isFinite(sample.heightM)
        ? sample.heightM
        : nearGround
          ? NaN
          : 0;
      if (!Number.isFinite(heightM)) return null;
      return fromDegreesInto(sample.lon, sample.lat, heightM, out);
    }
    if (!nearGround) {
      const a = entry.fromCart,
        b = entry.toCart,
        f = sample.fraction;
      out.x = a.x + (b.x - a.x) * f;
      out.y = a.y + (b.y - a.y) * f;
      out.z = a.z + (b.z - a.z) * f;
      return out;
    }
    if (sample.fromSeq === sample.toSeq) {
      if (!Number.isFinite(entry.segment.from.h)) return null;
      const from = entry.fromCart;
      if (from) {
        out.x = from.x;
        out.y = from.y;
        out.z = from.z;
      }
      return out;
    }
    const path = entry.displayPaths?.get(sample.fromSeq);
    if (!path || path.toSeq !== sample.toSeq) return null;
    const scaled = sample.fraction * (path.positions.length - 1);
    const index = Math.min(path.positions.length - 2, Math.floor(scaled));
    // Keep scalar interpolation in this frame function. Passing the changing
    // fraction to the general Cesium helper boxes it in sampled V8 stacks.
    // On a track-following path the display course follows the curve.
    if (path.courses) sample.segmentCourseDeg = path.courses[index];
    const a = path.positions[index],
      b = path.positions[index + 1],
      f = scaled - index;
    out.x = a.x + (b.x - a.x) * f;
    out.y = a.y + (b.y - a.y) * f;
    out.z = a.z + (b.z - a.z) * f;
    return out;
  }
  function update() {
    if (!selected || !renderer) return;
    // A first-person view on the vehicle rides where its trail would start.
    renderer.setVisible(
      state._enabled &&
        state._vehicles.get(selected.key) === selected &&
        selected.key !== state._cockpitSubjectKey,
    );
    renderer.setDisplaySample(selected.sample, selected.marker?.position);
  }
  function select(entry) {
    clear();
    selected = entry;
    ensureRenderer();
    style();
    entry.pathRevision = -1;
    prepareEntry(entry);
    update();
    const feed =
      state._activeFeeds?.get(entry.feedId) ||
      getRegisteredTransitFeed(entry.feedId);
    if (feed?.historyRetention) {
      const controller = new AbortController();
      historyRequest = controller;
      source
        .getHistory(entry.feedId, entry.record.id, {
          signal: controller.signal,
        })
        .then((payload) => {
          if (
            controller.signal.aborted ||
            !state._enabled ||
            selected !== entry ||
            historyRequest !== controller
          )
            return;
          const mapping = new Map();
          for (const epoch of payload.epochs) {
            let id = null;
            for (const [candidate, context] of entry.track.epochs) {
              if (
                context.trip === epoch.trip &&
                context.route === epoch.route &&
                context.mode === epoch.mode
              ) {
                id = candidate;
                break;
              }
            }
            if (id === null) {
              id = Math.max(0, ...entry.track.epochs.keys()) + 1;
              entry.track.epochs.set(id, {
                trip: epoch.trip,
                route: epoch.route,
                mode: epoch.mode,
              });
            }
            mapping.set(epoch.id, id);
          }
          mergeHistory(
            entry.track,
            payload.fixes.map(([t, lat, lon, flags, epoch]) => ({
              t,
              lat,
              lon,
              flags,
              epoch: mapping.get(epoch),
            })),
          );
          entry.track.truncated ||= payload.truncated;
          entry.pathRevision = -1;
          parts.height.anchorFloors();
          prepareEntry(entry);
          update();
          services.render.governorRequestRender('transit-trail-backfill');
        })
        .catch(() => {
          // Session history remains usable if the optional retained read fails.
        })
        .finally(() => {
          if (historyRequest === controller) historyRequest = null;
        });
    }
    fadeTimer = setInterval(() => {
      if (!state._enabled || selected !== entry) return;
      parts.rendering.sampleIdle(entry);
      update();
      services.render.governorRequestRender('transit-trail-age');
    }, 1000);
  }
  function clear() {
    if (historyRequest) {
      historyRequest.abort();
      abortCount++;
      historyRequest = null;
    }
    if (fadeTimer != null) clearInterval(fadeTimer);
    fadeTimer = null;
    const previous = selected;
    selected = null;
    if (previous) releaseSelectionGeometry(previous);
    renderer?.destroy();
    renderer = null;
  }
  return {
    prepareEntry,
    trackIndexForFeed,
    samplePosition,
    select,
    clear,
    update,
    style,
    destroy: clear,
    requestDiagnostics: () => ({
      abortCount,
      pending: historyRequest !== null,
    }),
    diagnostics: () => renderer?.diagnostics() || null,
  };
}
