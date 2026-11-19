import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const types: Record<string, string> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  webp: "image/webp",
  woff2: "font/woff2",
};
const pages = new Set(["/", "/login", "/print", "/templates", "/templates/new", "/devices", "/jobs", "/users"]);

export function createStaticWeb(directory?: string) {
  const root = directory ? pathToFileURL(resolve(directory) + sep) : new URL("../web/dist/", import.meta.url);

  return async (req: Request, path: string, headers: Headers): Promise<Response | undefined> => {
    if (req.method !== "GET" && req.method !== "HEAD") return;

    const asset = /^\/assets\/[\w.-]+\.(js|css|svg|png|webp|woff2)$/.exec(path);
    if (asset || path === "/print-icon.svg") {
      const file = Bun.file(new URL("." + path, root));
      if (!await file.exists()) return;
      headers.set("Content-Type", types[asset?.[1] ?? "svg"]);
      headers.set("Content-Length", String(file.size));
      if (asset) headers.set("Cache-Control", "public, max-age=31536000, immutable");
      return new Response(req.method === "HEAD" ? null : file, { headers });
    }

    const page = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
    const browserNavigation = req.headers.get("accept")?.includes("text/html") && !path.split("/").at(-1)?.includes(".");
    if (!pages.has(page) && !/^\/templates\/[\w-]+\/edit$/.test(page) && !browserNavigation) return;

    const html = Bun.file(new URL("index.html", root));
    if (!await html.exists()) {
      return new Response(req.method === "HEAD" ? null : "前端尚未构建。请在 web 目录安装依赖并运行 bun run build。", {
        status: 503, headers,
      });
    }
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Content-Length", String(html.size));
    return new Response(req.method === "HEAD" ? null : html, { headers });
  };
}
