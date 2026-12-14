import type { AppDistribution } from "../../electron/shared/app-distribution.js";

export const DISTRIBUTION_INFO: Record<AppDistribution, { label: string; title: string }> = {
  "microsoft-store": {
    label: "Microsoft Store",
    title: "Installed from the Microsoft Store, which delivers updates for this copy.",
  },
  "windows-installer": { label: "Installer", title: "Installed with the Windows installer." },
  portable: { label: "Portable", title: "Portable Windows build, run without installing." },
  macos: { label: "macOS", title: "Packaged macOS app." },
  appimage: { label: "AppImage", title: "Linux AppImage." },
  "linux-package": { label: "Linux package", title: "Installed from a Linux package such as the .deb." },
  development: { label: "Development", title: "Running from source, not a packaged build." },
};
