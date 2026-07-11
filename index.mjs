#!/usr/bin/env node
// Serveur MCP « Comptaskill » : chercher, installer et proposer des skills Claude
// depuis le catalogue comptaskill.fr, directement dans un chat Claude.
//
// Variables d'environnement :
//   COMPTASKILL_URL         (déf. https://comptaskill.fr)
//   COMPTASKILL_SKILLS_DIR  (déf. ~/.claude/skills) — où installer les skills
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { unzipSync } from "fflate";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const BASE = (process.env.COMPTASKILL_URL || "https://comptaskill.fr").replace(/\/$/, "");
const SKILLS_DIR =
  process.env.COMPTASKILL_SKILLS_DIR || join(homedir(), ".claude", "skills");

const txt = (obj) => ({
  content: [
    { type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) },
  ],
});
const erreur = (e) => ({
  content: [{ type: "text", text: "Erreur : " + (e?.message || String(e)) }],
  isError: true,
});

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { Accept: "application/json", ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

const server = new McpServer({ name: "comptaskill", version: "1.0.0" });

server.tool(
  "rechercher_skills",
  "Cherche des skills Claude pour cabinets comptables dans le catalogue Comptaskill. Renvoie la liste (slug, nom, description, catégorie, note, téléchargements).",
  {
    recherche: z.string().optional().describe("Mots-clés (nom / description)"),
    categorie: z.string().optional().describe("Slug de catégorie (ex. fiscalite)"),
    tri: z.enum(["nom", "note", "telechargements"]).optional(),
  },
  async ({ recherche, categorie, tri }) => {
    try {
      const p = new URLSearchParams();
      if (recherche) p.set("q", recherche);
      if (categorie) p.set("categorie", categorie);
      if (tri) p.set("tri", tri);
      const data = await api(`/api/mcp/skills?${p.toString()}`);
      return txt(data);
    } catch (e) {
      return erreur(e);
    }
  },
);

server.tool(
  "lister_categories",
  "Liste les catégories du catalogue Comptaskill avec le nombre de skills.",
  {},
  async () => {
    try {
      return txt(await api("/api/mcp/categories"));
    } catch (e) {
      return erreur(e);
    }
  },
);

server.tool(
  "details_skill",
  "Détail d'un skill Comptaskill par son slug : métadonnées + contenu du SKILL.md (documentation).",
  { slug: z.string().describe("Identifiant du skill, ex. attestations") },
  async ({ slug }) => {
    try {
      return txt(await api(`/api/mcp/skills/${encodeURIComponent(slug)}`));
    } catch (e) {
      return erreur(e);
    }
  },
);

server.tool(
  "installer_skill",
  "Télécharge un skill Comptaskill et l'installe dans le dossier de skills de Claude (~/.claude/skills par défaut). Redémarrez Claude ensuite pour qu'il le détecte.",
  {
    slug: z.string().describe("Identifiant du skill à installer"),
    dossier: z
      .string()
      .optional()
      .describe("Dossier d'installation (déf. ~/.claude/skills)"),
  },
  async ({ slug, dossier }) => {
    try {
      if (!SLUG_RE.test(slug)) throw new Error("Slug invalide.");
      const target = resolve(dossier || SKILLS_DIR);

      const res = await fetch(`${BASE}/api/mcp/skills/${slug}/archive`);
      if (!res.ok) {
        throw new Error(
          res.status === 404
            ? `Skill « ${slug} » introuvable.`
            : `Téléchargement impossible (HTTP ${res.status}).`,
        );
      }
      const zip = new Uint8Array(await res.arrayBuffer());
      const files = unzipSync(zip);

      const ecrits = [];
      for (const [name, data] of Object.entries(files)) {
        if (name.endsWith("/")) continue; // dossier
        // Anti zip-slip : rejette tout chemin remontant hors de la cible
        const dest = resolve(target, name);
        if (dest !== target && !dest.startsWith(target + sep)) {
          throw new Error(`Entrée d'archive suspecte ignorée : ${name}`);
        }
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, data);
        ecrits.push(name);
      }

      return txt({
        ok: true,
        message: `Skill « ${slug} » installé (${ecrits.length} fichiers). Redémarrez Claude / Claude Code pour qu'il soit détecté.`,
        dossier: join(target, slug),
        fichiers: ecrits,
      });
    } catch (e) {
      return erreur(e);
    }
  },
);

server.tool(
  "proposer_skill",
  "Propose un skill au catalogue Comptaskill à partir de l'URL d'un repo GitHub public (ou d'un dossier /tree/branche/chemin). La soumission passe en modération avant publication.",
  {
    url: z
      .string()
      .describe("owner/repo, https://github.com/owner/repo, ou .../tree/branche/dossier"),
  },
  async ({ url }) => {
    try {
      const data = await api("/api/mcp/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      return txt(data);
    } catch (e) {
      return erreur(e);
    }
  },
);

await server.connect(new StdioServerTransport());
