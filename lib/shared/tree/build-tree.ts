/** A record placed in a tree: the record and the records under it, in input order. */
export type TreeNode<Row> = {
  row: Row;
  depth: number;
  children: TreeNode<Row>[];
};

/** How `buildTree` reads a record's id and its parent's id (null for a top record). */
export type TreeKeys<Row> = {
  id: (row: Row) => string;
  parent: (row: Row) => string | null;
};

/**
 * Records with a parent column as a tree, for a list or a picker: the top records and, under
 * each, its children in input order. A record whose parent is missing (deleted, filtered out)
 * becomes a top record, and so does every record of a cycle a damaged file holds, so nothing
 * is ever dropped.
 */
export const buildTree = <Row>(
  rows: readonly Row[],
  keys: TreeKeys<Row>
): TreeNode<Row>[] => {
  const list = rows.map(
    (row) => ({ row, depth: 0, children: [] }) as TreeNode<Row>
  );
  // A parent is found by its id; of two records that share one (a damaged file), the first
  // is the parent, and the second is still placed.
  const nodes = new Map<string, TreeNode<Row>>();
  for (const node of list) {
    const id = keys.id(node.row);
    if (!nodes.has(id)) nodes.set(id, node);
  }
  const roots: TreeNode<Row>[] = [];
  // Whether a record's chain of parents ends at a top record (not in a cycle), remembered for
  // every record on the way, so a deep tree is walked once.
  const reaches = new Map<string, boolean>();
  const reachesRoot = (id: string): boolean => {
    const path: string[] = [];
    const seen = new Set<string>();
    let current: string | null = id;
    let result = true;
    while (current !== null) {
      const known = reaches.get(current);
      if (known !== undefined) {
        result = known;
        break;
      }
      if (seen.has(current)) {
        result = false;
        break;
      }
      seen.add(current);
      path.push(current);
      const node = nodes.get(current);
      current = node === undefined ? null : keys.parent(node.row);
    }
    for (const step of path) reaches.set(step, result);
    return result;
  };
  for (const node of list) {
    const parentId = keys.parent(node.row);
    const parent = parentId === null ? undefined : nodes.get(parentId);
    if (parent === undefined || !reachesRoot(keys.id(node.row)))
      roots.push(node);
    else parent.children.push(node);
  }
  // A loop, not recursion: a long chain (a damaged file, an imported list) must not overflow
  // the stack.
  const pending = [...roots];
  for (let node = pending.pop(); node !== undefined; node = pending.pop())
    for (const child of node.children) {
      child.depth = node.depth + 1;
      pending.push(child);
    }
  return roots;
};
