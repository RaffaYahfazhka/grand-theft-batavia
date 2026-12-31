/**
 * src/gta/gta-sim.worker.js
 * Off-Thread Web Worker for GTA Road-Graph A* GPS Routing & Spatial Queries.
 * - Zero Math.random(), Transferable TypedArray I/O (zero main-thread stall).
 */

let nodeCoords = null; // Float32Array [x0, z0, x1, z1, ...]
let nodeCount = 0;
let adjHead = null;    // Int32Array(nodeCount + 1) CSR offsets
let adjTo = null;      // Int32Array(edgeEntryCount)
let adjLen = null;     // Float32Array(edgeEntryCount)
let adjEdgeIdx = null; // Int32Array(edgeEntryCount) (encoded: edgeIdx * 2 + reverseFlag)
let edgePtOff = null;  // Int32Array(edgeCount + 1)
let edgePts = null;    // Float32Array [x0, z0, ...]

function findNearestNode(x, z) {
  let best = -1;
  let bestD2 = Infinity;
  for (let i = 0; i < nodeCount; i++) {
    const dx = nodeCoords[i * 2] - x;
    const dz = nodeCoords[i * 2 + 1] - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = i;
    }
  }
  return best;
}

function runRoute(fromX, fromZ, toX, toZ) {
  if (!nodeCoords || nodeCount === 0 || !adjHead) {
    return new Float32Array([fromX, fromZ, toX, toZ]);
  }
  const startId = findNearestNode(fromX, fromZ);
  const goalId = findNearestNode(toX, toZ);
  if (startId < 0 || goalId < 0 || startId === goalId) {
    return new Float32Array([fromX, fromZ, toX, toZ]);
  }

  const gx = nodeCoords[goalId * 2];
  const gz = nodeCoords[goalId * 2 + 1];

  const dist = new Float32Array(nodeCount);
  dist.fill(1e30);
  const prevNode = new Int32Array(nodeCount);
  prevNode.fill(-1);
  const prevEdge = new Int32Array(nodeCount);
  prevEdge.fill(-1);

  // Flat binary min-heap
  const heapN = [];
  const heapF = [];
  const push = (n, f) => {
    heapN.push(n);
    heapF.push(f);
    let i = heapN.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      const tn = heapN[p]; heapN[p] = heapN[i]; heapN[i] = tn;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf;
      i = p;
    }
  };
  const pop = () => {
    const top = heapN[0];
    const ln = heapN.pop();
    const lf = heapF.pop();
    if (heapN.length > 0) {
      heapN[0] = ln;
      heapF[0] = lf;
      let i = 0;
      const sz = heapN.length;
      for (;;) {
        let s = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < sz && heapF[l] < heapF[s]) s = l;
        if (r < sz && heapF[r] < heapF[s]) s = r;
        if (s === i) break;
        const tn = heapN[i]; heapN[i] = heapN[s]; heapN[s] = tn;
        const tf = heapF[i]; heapF[i] = heapF[s]; heapF[s] = tf;
        i = s;
      }
    }
    return top;
  };

  dist[startId] = 0;
  push(startId, Math.hypot(nodeCoords[startId * 2] - gx, nodeCoords[startId * 2 + 1] - gz));

  let visited = 0;
  let found = false;
  while (heapN.length > 0 && visited < 20000) {
    const u = pop();
    visited++;
    if (u === goalId) {
      found = true;
      break;
    }
    const dU = dist[u];
    const h0 = adjHead[u];
    const h1 = adjHead[u + 1];
    for (let k = h0; k < h1; k++) {
      const v = adjTo[k];
      const nd = dU + adjLen[k];
      if (nd < dist[v]) {
        dist[v] = nd;
        prevNode[v] = u;
        prevEdge[v] = adjEdgeIdx[k];
        const h = Math.hypot(nodeCoords[v * 2] - gx, nodeCoords[v * 2 + 1] - gz);
        push(v, nd + h);
      }
    }
  }

  if (!found) {
    return new Float32Array([fromX, fromZ, toX, toZ]);
  }

  const chain = [];
  let cur = goalId;
  while (cur !== startId && cur >= 0) {
    chain.push(prevEdge[cur]);
    cur = prevNode[cur];
  }
  chain.reverse();

  // Count total output floats
  let totalCoords = 4; // from + to
  for (let i = 0; i < chain.length; i++) {
    const eIdx = chain[i] >> 1;
    totalCoords += (edgePtOff[eIdx + 1] - edgePtOff[eIdx]);
  }
  const out = new Float32Array(totalCoords);
  let wp = 0;
  out[wp++] = fromX;
  out[wp++] = fromZ;
  for (let i = 0; i < chain.length; i++) {
    const code = chain[i];
    const eIdx = code >> 1;
    const rev = (code & 1) === 1;
    const p0 = edgePtOff[eIdx];
    const p1 = edgePtOff[eIdx + 1];
    if (!rev) {
      for (let k = p0; k < p1; k += 2) {
        out[wp++] = edgePts[k];
        out[wp++] = edgePts[k + 1];
      }
    } else {
      for (let k = p1 - 2; k >= p0; k -= 2) {
        out[wp++] = edgePts[k];
        out[wp++] = edgePts[k + 1];
      }
    }
  }
  out[wp++] = toX;
  out[wp++] = toZ;
  return out;
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.op) return;
  if (msg.op === 'initGraph') {
    nodeCoords = new Float32Array(msg.nodeCoords);
    nodeCount = msg.nodeCount | 0;
    adjHead = new Int32Array(msg.adjHead);
    adjTo = new Int32Array(msg.adjTo);
    adjLen = new Float32Array(msg.adjLen);
    adjEdgeIdx = new Int32Array(msg.adjEdgeIdx);
    edgePtOff = new Int32Array(msg.edgePtOff);
    edgePts = new Float32Array(msg.edgePts);
    self.postMessage({ op: 'ready', nodeCount });
    return;
  }
  if (msg.op === 'route') {
    const pts = runRoute(msg.fromX, msg.fromZ, msg.toX, msg.toZ);
    self.postMessage({ op: 'route', reqId: msg.reqId, pts: pts.buffer }, [pts.buffer]);
  }
};
