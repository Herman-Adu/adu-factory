// The package managers a repo can use, as the engine reads them from its files.
import { packageManagerOf } from "../../scripts/worktree/package-manager.mjs";

export const usedBy = (files: Record<string, string>) => packageManagerOf((rel) => files[rel] ?? null);
export const npm = usedBy({});
export const pnpm = usedBy({ "pnpm-lock.yaml": "" });
export const yarn1 = usedBy({ "yarn.lock": "# yarn lockfile v1\n" });
export const yarn2 = usedBy({ "package.json": '{"packageManager":"yarn@2.4.3"}' });
export const yarn4 = usedBy({ "yarn.lock": "__metadata:\n  version: 8\n" });
