export const BASE_URL =
  "https://raw.githubusercontent.com/lihaohong6/BlueArchiveModels/main/";

export interface ModelEntry {
  name: string;
  file: string;
}

/* filled by loadCatalog() from the real repo listing */
export const catalog: ModelEntry[] = [];

const REPO = "lihaohong6/BlueArchiveModels";
const KEY = "ba-catalog-v1";
const TTL = 6 * 3600 * 1000;
const FALLBACK = ["Toki", "Utaha", "Wakamo", "Yuuka", "Yuzu", "Tsurugi", "Shun", "Subaru", "Sumire"];

function toEntries(paths: string[]): ModelEntry[] {
  return paths
    .filter((p) => /\.glb$/i.test(p))
    .map((p) => ({ file: p, name: p.replace(/\.glb$/i, "") }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function fromJsdelivr(): Promise<string[]> {
  const r = await fetch(`https://data.jsdelivr.com/v1/packages/gh/${REPO}@main?structure=flat`);
  if (!r.ok) throw new Error(`jsdelivr ${r.status}`);
  const j = (await r.json()) as { files: { name: string }[] };
  return j.files.map((f) => f.name.replace(/^\//, ""));
}

async function fromGithub(): Promise<string[]> {
  const r = await fetch(`https://api.github.com/repos/${REPO}/git/trees/main?recursive=1`);
  if (!r.ok) throw new Error(`github ${r.status}`);
  const j = (await r.json()) as { tree: { type: string; path: string }[] };
  return j.tree.filter((t) => t.type === "blob").map((t) => t.path);
}

export async function loadCatalog(): Promise<void> {
  let list: ModelEntry[] = [];
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? "null") as { t: number; l: ModelEntry[] } | null;
    if (c && Date.now() - c.t < TTL && c.l.length) list = c.l;
  } catch {
    /* ignore */
  }
  if (!list.length) {
    for (const src of [fromGithub, fromJsdelivr]) {
      try {
        list = toEntries(await src());
        if (list.length) break;
      } catch (e) {
        console.warn("catalog source failed", e);
      }
    }
    if (list.length) {
      try {
        localStorage.setItem(KEY, JSON.stringify({ t: Date.now(), l: list }));
      } catch {
        /* ignore */
      }
    }
  }
  if (!list.length) list = FALLBACK.map((n) => ({ name: n, file: `${n}.glb` }));
  catalog.splice(0, catalog.length, ...list);
}

export function modelUrl(file: string): string {
  return BASE_URL + file.split("/").map(encodeURIComponent).join("/");
}
