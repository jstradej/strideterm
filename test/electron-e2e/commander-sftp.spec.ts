import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startSftpTestServer } from "../../electron/backend/ssh/test-support/sftp-test-server.js";
import { assertNoRendererErrors, closeApp, launchApp, type LaunchedApp } from "./helpers.js";

// eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring the fixtures argument
test("Commander copies between a workspace and a saved Built-in SSH host", async ({}, testInfo) => {
  const localRoot = testInfo.outputPath("workspace");
  const remoteRoot = testInfo.outputPath("server");
  const localDirectory = path.join(localRoot, "local-here");
  const remoteDirectory = path.join(remoteRoot, "remote-here");
  const localDrop = path.join(localDirectory, "local-drop");
  const remoteDrop = path.join(remoteDirectory, "remote-drop");
  const writeLocalNested = (text: string) => writeFile(path.join(localDirectory, "local-tree", "nested.txt"), text);
  const remoteNested = path.join(remoteDirectory, "local-tree", "nested.txt");
  const hostName = "Commander test server";
  await Promise.all([
    mkdir(path.join(localDirectory, "local-tree"), { recursive: true }),
    mkdir(path.join(remoteDirectory, "remote-tree"), { recursive: true }),
    mkdir(localDrop, { recursive: true }),
    mkdir(remoteDrop, { recursive: true }),
  ]);
  await Promise.all([
    writeLocalNested("local folder"),
    writeFile(path.join(remoteDirectory, "remote-tree", "nested.txt"), "remote folder"),
    writeFile(path.join(localDirectory, "local-drag.txt"), "local drag"),
    writeFile(path.join(remoteDirectory, "remote-drag.txt"), "remote drag"),
  ]);

  const server = await startSftpTestServer({ rootDir: remoteRoot, home: "/remote-here" });
  let launched: LaunchedApp | undefined;
  try {
    launched = await launchApp("seeded", {
      patchState(state) {
        (state.workspaces as { cwd: string }[])[0].cwd = localRoot;
        state.ssh = {
          hosts: [
            {
              id: "commander-test-server",
              name: hostName,
              host: "127.0.0.1",
              port: server.port,
              username: "alice",
              auth: { methods: ["password"] },
              advanced: { launchVia: "ssh2" },
              hostKeyPolicy: "accept-new",
              jump: [],
            },
          ],
          keys: [],
          certificates: [],
          knownHosts: {},
          settings: {},
        };
      },
    });
    const { page } = launched;
    await page
      .locator('[data-role="tab-actions"]')
      .getByRole("button", { name: "Open Commander", exact: true })
      .click();
    const left = page.getByRole("listbox", { name: "left panel" });
    const right = page.getByRole("listbox", { name: "right panel" });
    const rightPane = page.locator(".fcp").filter({ has: right });
    await rightPane.getByRole("button", { name: /^Choose file source/ }).click();
    await rightPane.getByRole("button", { name: hostName, exact: true }).click();
    const passwordPrompt = page.locator(".ssh-auth-prompt");
    await passwordPrompt.locator('input[type="password"]').fill(server.password);
    await passwordPrompt.getByRole("button", { name: "Submit", exact: true }).click();

    await expect(right.getByRole("option", { name: /remote-tree/ })).toBeVisible();
    await right.getByRole("option", { name: /remote-tree/ }).click();
    await page.keyboard.press("F7");
    const folderDialog = page.locator(".prompt-dialog");
    await folderDialog.getByLabel("Folder name").fill("created-remotely");
    await folderDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(right.getByRole("option", { name: /created-remotely/ })).toBeVisible();

    await right.getByRole("option", { name: /remote-drag/ }).click();
    await page.keyboard.press("F3");
    await expect(page.locator(".fcq")).toContainText("remote drag");
    await page.keyboard.press("Escape");
    await page.keyboard.press("F4");
    const editor = page.getByRole("dialog", { name: "Edit Remote File" });
    await expect(editor.getByRole("textbox")).toHaveValue("remote drag");
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);

    await page.keyboard.press("Shift+F4");
    const create = page.getByRole("dialog", { name: "New Remote File" });
    await create.getByLabel("File name").fill("created.txt");
    await create.getByLabel("File contents").fill("created remotely");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(create).toHaveCount(0);
    expect(await readFile(path.join(remoteDirectory, "created.txt"), "utf8")).toBe("created remotely");

    async function confirmCopy(direction: "Upload" | "Download", name: string) {
      const dialog = page.locator(".confirm-dialog");
      await expect(dialog.getByRole("heading", { name: direction + " " + name, exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: direction, exact: true })).toBeFocused();
      await page.keyboard.press("Enter");
    }
    const contents = (file: string) => readFile(file, "utf8").catch(() => undefined);

    await left.getByRole("option", { name: /local-here/ }).dblclick();
    await left.getByRole("option", { name: /local-tree/ }).click();
    await page.keyboard.press("F5");
    await confirmCopy("Upload", "local-tree");
    await expect.poll(() => contents(remoteNested)).toBe("local folder");
    await expect(right.getByRole("option", { name: /local-tree/ })).toBeVisible();

    // Repeating the upload must not let Enter overwrite the existing destination.
    await writeLocalNested("changed locally");
    await left.getByRole("option", { name: /local-tree/ }).click();
    await page.keyboard.press("F5");
    await confirmCopy("Upload", "local-tree");
    await expect(page.getByTestId("sftp-conflict-dialog")).toContainText("/remote-here/local-tree");
    await expect(page.getByTestId("sftp-conflict-cancel")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("sftp-conflict-dialog")).toHaveCount(0);
    expect(await contents(remoteNested)).toBe("local folder");

    await right.getByRole("option", { name: /remote-tree/ }).click();
    await page.keyboard.press("F5");
    await confirmCopy("Download", "remote-tree");
    await expect.poll(() => contents(path.join(localDirectory, "remote-tree", "nested.txt"))).toBe("remote folder");
    await expect(left.getByRole("option", { name: /remote-tree/ })).toBeVisible();

    const localDrag = left.getByRole("option", { name: /local-drag/ });
    await localDrag.click();
    await localDrag.dragTo(right.getByRole("option", { name: /remote-drop/ }));
    await confirmCopy("Upload", "local-drag.txt");
    await expect.poll(() => contents(path.join(remoteDrop, "local-drag.txt"))).toBe("local drag");

    const remoteDrag = right.getByRole("option", { name: /remote-drag/ });
    await remoteDrag.click();
    await remoteDrag.dragTo(left.getByRole("option", { name: /local-drop/ }));
    await confirmCopy("Download", "remote-drag.txt");
    await expect.poll(() => contents(path.join(localDrop, "remote-drag.txt"))).toBe("remote drag");

    await page.locator(".fc").focus();
    await page.keyboard.press("Alt+F1");
    await page.getByRole("button", { name: "New SSH connection…" }).click();
    await page.getByPlaceholder("bastion.example.com").fill("127.0.0.1");
    await page.getByPlaceholder("alice").fill("alice");
    await page.locator(".auth-field .custom-select__button").click();
    await page.getByRole("option", { name: "Password / prompt (MFA)" }).click();
    await page.locator(".quick-advanced summary").click();
    await page.getByPlaceholder("Use SSH configuration").fill(String(server.port));
    await page.locator(".title-input").fill("Temporary SFTP");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const accept = page.getByRole("button", { name: "Accept once", exact: true });
    const password = passwordPrompt.locator('input[type="password"]');
    const remoteFile = left.getByRole("option", { name: /remote-drag/ });
    for (let i = 0; i < 3; i++) {
      await expect(password.or(accept).or(remoteFile).first()).toBeVisible();
      if (await remoteFile.isVisible()) break;
      if (await accept.isVisible()) await accept.click();
      else {
        await password.fill(server.password);
        await passwordPrompt.getByRole("button", { name: "Submit", exact: true }).click();
        await expect(password).toBeHidden();
      }
    }
    await expect(remoteFile).toBeVisible();
    await expect(right.getByRole("option", { name: /remote-drag/ })).toBeVisible();
    assertNoRendererErrors(launched);
  } finally {
    await closeApp(launched);
    await server.close();
  }
});
