const ALL_DIGITS = (1 << 9) - 1;
const housesByCell = Array.from({ length: 81 }, (_, i) => {
  const row = Math.floor(i / 9);
  const col = i % 9;
  const box = Math.floor(row / 3) * 3 + Math.floor(col / 3);
  return [row, 9 + col, 18 + box];
});
const bitCounts = new Uint8Array(ALL_DIGITS + 1);
for (let mask = 1; mask <= ALL_DIGITS; mask++) bitCounts[mask] = bitCounts[mask >> 1] + (mask & 1);

// Count up to two solutions. Candidate notes are deliberately absent from the input.
export function countSolutions(values) {
  if (typeof values !== "string" || !/^[0-9]{81}$/.test(values)) throw new Error("檢查需要 81 格大數字。");
  const used = new Uint16Array(27);
  const empty = [];
  for (let i = 0; i < values.length; i++) {
    const digit = Number(values[i]);
    if (!digit) {
      empty.push(i);
      continue;
    }
    const [row, col, box] = housesByCell[i];
    const bit = 1 << (digit - 1);
    if ((used[row] | used[col] | used[box]) & bit) return 0;
    used[row] |= bit;
    used[col] |= bit;
    used[box] |= bit;
  }

  function search(depth, limit) {
    if (depth === empty.length) return 1;
    let best = depth;
    let options = 0;
    let fewest = 10;
    // Search the tightest empty cell first so contradictions stop the search early.
    for (let j = depth; j < empty.length; j++) {
      const [row, col, box] = housesByCell[empty[j]];
      const available = ALL_DIGITS & ~(used[row] | used[col] | used[box]);
      const count = bitCounts[available];
      if (count === 0) return 0;
      if (count < fewest) {
        best = j;
        options = available;
        fewest = count;
        if (count === 1) break;
      }
    }

    [empty[depth], empty[best]] = [empty[best], empty[depth]];
    const [row, col, box] = housesByCell[empty[depth]];
    let found = 0;
    while (options && found < limit) {
      const bit = options & -options;
      options &= ~bit;
      used[row] |= bit;
      used[col] |= bit;
      used[box] |= bit;
      found += search(depth + 1, limit - found);
      used[row] &= ~bit;
      used[col] &= ~bit;
      used[box] &= ~bit;
    }
    [empty[depth], empty[best]] = [empty[best], empty[depth]];
    return found;
  }

  return search(0, 2);
}

if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope) {
  globalThis.addEventListener("message", event => globalThis.postMessage(countSolutions(event.data)));
}
