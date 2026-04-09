import path from "node:path";

export function normalizePath(inputPath: string): string {
  const resolved = path.resolve(inputPath).replace(/\//g, "\\");
  const root = path.parse(resolved).root.replace(/\//g, "\\");

  if (resolved.toLowerCase() === root.toLowerCase()) {
    return root.toLowerCase();
  }

  return resolved.replace(/\\+$/, "").toLowerCase();
}

export function isSameOrParentPath(parentPath: string, childPath: string): boolean {
  const normalizedParent = normalizePath(parentPath);
  const normalizedChild = normalizePath(childPath);
  const prefix = normalizedParent.endsWith("\\") ? normalizedParent : `${normalizedParent}\\`;
  return normalizedChild === normalizedParent || normalizedChild.startsWith(prefix);
}
