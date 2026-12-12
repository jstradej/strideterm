import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, test, vi } from "vitest";
import SettingsTelegramTab from "./SettingsTelegramTab.vue";
import { apiKey } from "../../../types/keys.js";
import CustomSelect from "../../common/CustomSelect.vue";
import { useAppStore } from "../../../stores/app.js";

describe("SettingsTelegramTab", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  test("opening an existing connection adopts its saved snapshot without writing", async () => {
    const updateTelegramPreferences = vi.fn(async () => ({ payload: {} }));
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          connections: [
            {
              id: "tg-1",
              label: "Alerts",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              notificationsEnabled: false,
              pollSeconds: 30,
              profileId: "work",
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: { provide: { [apiKey]: { updateTelegramPreferences } } },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    expect(updateTelegramPreferences).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="telegram-preferences-unsupported"]').exists()).toBe(false);
  });

  test("keeps older remote preference edits local until explicit verified save", async () => {
    const updateTelegramPreferences = vi.fn(async () => ({ payload: {} }));
    const saveTelegramConnection = vi.fn(async () => ({ payload: {} }));
    useAppStore().isRemoteTransport = true;
    useAppStore().payload = { meta: { capabilities: {} } } as never;
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          connections: [
            {
              id: "tg-1",
              label: "Alerts",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: { provide: { [apiKey]: { updateTelegramPreferences, saveTelegramConnection } } },
    });
    vi.useFakeTimers();
    try {
      await wrapper.find(".connection-item__header").trigger("click");
      expect(wrapper.find('[data-testid="telegram-preferences-manual-save"]').exists()).toBe(true);
      const name = wrapper.get('input[placeholder="My Telegram bot"]');
      expect(name.attributes("disabled")).toBeUndefined();
      await name.setValue("Manual name");
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      expect(updateTelegramPreferences).not.toHaveBeenCalled();
      expect(saveTelegramConnection).not.toHaveBeenCalled();

      await wrapper
        .findAll("button")
        .find((button) => button.text() === "Verify and save connection")!
        .trigger("click");
      await flushPromises();
      expect(saveTelegramConnection).toHaveBeenCalledWith(
        expect.objectContaining({ id: "tg-1", label: "Manual name", chatId: "12345" }),
      );
      expect(updateTelegramPreferences).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("enables automation for a new connection while preserving the old empty filter", async () => {
    const updateTelegramPreferences = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          defaultPollSeconds: 5,
          connections: [
            {
              id: "old",
              label: "Old",
              botTokenRef: "cred:old",
              chatId: "123",
              enabled: true,
              pollSeconds: 5,
              profileId: "",
              forwardKinds: [],
            },
          ],
        },
      },
      global: {
        provide: { [apiKey]: { saveTelegramConnection: vi.fn(), updateTelegramPreferences, refreshTelegram: vi.fn() } },
      },
    });
    await wrapper.find(".connection-item__header").trigger("click");
    const automationInputs = () =>
      wrapper
        .findAll(".forward-kinds__item")
        .filter((label) => label.text().includes("Automation"))
        .map((label) => label.find("input").element as HTMLInputElement);
    expect(automationInputs()[0].checked).toBe(false);
    await wrapper
      .findAll(".forward-kinds__item")
      .find((label) => label.text().includes("Automation"))!
      .find("input")
      .setValue(true);
    const waiting = wrapper
      .findAll(".forward-kinds__item")
      .find((label) => label.text().includes("Waiting"))!
      .find("input");
    expect((waiting.element as HTMLInputElement).checked).toBe(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("Add connection"))!
      .trigger("click");
    await flushPromises();
    expect(automationInputs().map((input) => input.checked)).toEqual([true]);
  });

  test("saves the selected profile id with a Telegram connection", async () => {
    const updateTelegramPreferences = vi.fn(async (_payload: Record<string, unknown>) => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    const saveTelegramConnection = vi.fn(async () => ({
      payload: {
        appState: {
          settings: {
            integrations: {
              telegram: {
                connections: [],
              },
            },
          },
        },
      },
    }));

    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [
          { id: "personal", name: "Personal" },
          { id: "work", name: "Work" },
        ],
        telegramSettings: {
          defaultPollSeconds: 5,
          connections: [
            {
              id: "tg-1",
              label: "Bot",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              profileId: "",
              forwardKinds: [],
            },
          ],
        },
      },
      global: {
        provide: {
          [apiKey]: {
            saveTelegramConnection,
            updateTelegramPreferences,
            refreshTelegram: vi.fn(),
          },
        },
      },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    await wrapper.findComponent(CustomSelect).setValue("work");
    await wrapper.find(".connection-item__header").trigger("click");

    expect(updateTelegramPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "tg-1",
        profileId: "work",
      }),
    );
    expect(saveTelegramConnection).not.toHaveBeenCalled();
    expect(updateTelegramPreferences.mock.calls[0]?.[0]).not.toHaveProperty("botToken");
    expect(updateTelegramPreferences.mock.calls[0]?.[0]).not.toHaveProperty("chatId");
  });

  test("auto-saves the existing connection name and polling interval only", async () => {
    const updateTelegramPreferences = vi.fn(async (_payload: Record<string, unknown>) => ({ payload: {} }));
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          connections: [
            {
              id: "tg-1",
              label: "Alerts",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: { provide: { [apiKey]: { updateTelegramPreferences } } },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    await wrapper.get('input[placeholder="My Telegram bot"]').setValue("Team alerts");
    await wrapper.get('input[type="number"]').setValue("30");
    await wrapper.find(".connection-item__header").trigger("click");

    expect(updateTelegramPreferences).toHaveBeenCalledWith({ id: "tg-1", label: "Team alerts", pollSeconds: 30 });
    expect(updateTelegramPreferences.mock.calls[0]?.[0]).not.toHaveProperty("botToken");
    expect(updateTelegramPreferences.mock.calls[0]?.[0]).not.toHaveProperty("chatId");
  });

  test("keeps an existing remote editor row after the server returns slim Telegram settings", async () => {
    const updateTelegramPreferences = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    useAppStore().isRemoteTransport = true;
    useAppStore().payload = { meta: { capabilities: { telegramPreferencesAutosave: true } } } as never;
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          connections: [
            {
              id: "tg-1",
              label: "Alerts",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: { provide: { [apiKey]: { updateTelegramPreferences } } },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    await wrapper.get('input[placeholder="My Telegram bot"]').setValue("Team alerts");
    await wrapper.find(".connection-item__header").trigger("click");
    await flushPromises();

    expect(updateTelegramPreferences).toHaveBeenCalledWith({ id: "tg-1", label: "Team alerts" });
    expect(wrapper.findAll(".connection-item")).toHaveLength(1);
    expect(wrapper.find(".connection-item__label").text()).toBe("Team alerts");
  });

  test("keeps token and chat changes in the explicit verify-and-save transaction", async () => {
    const updateTelegramPreferences = vi.fn(async (_payload: Record<string, unknown>) => ({ payload: {} }));
    const saveTelegramConnection = vi.fn(async () => ({ payload: {} }));
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          connections: [
            {
              id: "tg-1",
              label: "Alerts",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: { provide: { [apiKey]: { updateTelegramPreferences, saveTelegramConnection } } },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    expect(wrapper.get("button.connection-item__header").attributes("aria-expanded")).toBe("true");
    await wrapper.get('input[placeholder="My Telegram bot"]').setValue("Team bot");
    expect(wrapper.text()).not.toContain("Verify and save connection");
    await wrapper.get('input[placeholder="1234567890:ABC-..."]').setValue("new-token");
    await wrapper.get('input[placeholder="Auto-fill via Detect, or type manually"]').setValue("67890");
    expect(updateTelegramPreferences).not.toHaveBeenCalled();
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Verify and save connection")!
      .trigger("click");
    await flushPromises();

    expect(saveTelegramConnection).toHaveBeenCalledWith(
      expect.objectContaining({ id: "tg-1", botToken: "new-token", chatId: "67890" }),
    );
    expect(updateTelegramPreferences).toHaveBeenCalledWith({ id: "tg-1", label: "Team bot" });
  });

  test("turns off automatic forwarding without changing polling and saves the choice", async () => {
    const updateTelegramPreferences = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    const saveTelegramConnection = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          defaultPollSeconds: 5,
          connections: [
            {
              id: "tg-1",
              label: "Bot",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              profileId: "",
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: {
        provide: {
          [apiKey]: {
            saveTelegramConnection,
            updateTelegramPreferences,
            refreshTelegram: vi.fn(),
          },
        },
      },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    const notificationToggle = wrapper
      .findAll("label")
      .find((label) => label.text().includes("Forward automatic notifications"))!
      .find("input[type='checkbox']");
    expect((notificationToggle.element as HTMLInputElement).checked).toBe(true);
    await notificationToggle.setValue(false);
    expect(wrapper.get(".forward-kinds__item input").attributes("disabled")).toBeDefined();
    expect(wrapper.get(".forward-kinds__item").text()).toContain("Waiting");
    expect(wrapper.text()).toContain("Your selected filter will apply when forwarding is enabled.");
    const pollingToggle = wrapper
      .findAll(".connection-form__fields > label")
      .find((label) => label.text().includes("Enable polling"))!
      .find("input[type='checkbox']");
    expect((pollingToggle.element as HTMLInputElement).checked).toBe(true);

    await wrapper.find(".connection-item__header").trigger("click");
    expect(updateTelegramPreferences).toHaveBeenCalledWith({ id: "tg-1", notificationsEnabled: false });
    expect(saveTelegramConnection).not.toHaveBeenCalled();
  });

  // openAddForm/addDraft/editDraft all built their blank shape independently
  // (3 copies) before being unified onto one makeBlankDraft() factory.
  // Reopening the add form after cancelling a partially-filled one must still
  // come back blank.
  test("re-opening the add form after cancel discards the previous draft", async () => {
    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: { defaultPollSeconds: 5, connections: [] },
      },
      global: {
        provide: {
          [apiKey]: { saveTelegramConnection: vi.fn(), refreshTelegram: vi.fn() },
        },
      },
    });

    await wrapper.find("button.button--ghost").trigger("click");
    const labelInput = () => wrapper.find('input[placeholder="My Telegram bot"]');
    await labelInput().setValue("temp label");
    expect((labelInput().element as HTMLInputElement).value).toBe("temp label");

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "Cancel")!
      .trigger("click");
    await wrapper.find("button.button--ghost").trigger("click");

    expect((labelInput().element as HTMLInputElement).value).toBe("");
  });

  test("the forward filter auto-saves", async () => {
    // The form always carried `forwardKinds` through save but rendered no
    // control for it, so `question` and `auto_approved` were backend
    // capabilities with no way to reach them — while the connection tooltip
    // claimed expanding a row let you edit the "forward filter".
    const updateTelegramPreferences = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    const saveTelegramConnection = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));

    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          defaultPollSeconds: 5,
          connections: [
            {
              id: "tg-1",
              label: "Bot",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              profileId: "",
              forwardKinds: ["waiting"],
            },
          ],
        },
      },
      global: {
        provide: {
          [apiKey]: {
            saveTelegramConnection,
            updateTelegramPreferences,
            refreshTelegram: vi.fn(),
          },
        },
      },
    });

    await wrapper.find(".connection-item__header").trigger("click");

    const kindBox = (label: string) => {
      const found = wrapper.findAll(".forward-kinds__item").find((item) => item.text().includes(label));
      if (!found) throw new Error(`forward-kind checkbox "${label}" not found`);
      return found.find("input[type='checkbox']");
    };

    // The saved filter is reflected.
    expect((kindBox("Waiting").element as HTMLInputElement).checked).toBe(true);
    expect((kindBox("Question").element as HTMLInputElement).checked).toBe(false);
    // Both kinds the review flagged as unreachable are offered.
    expect(kindBox("Question").exists()).toBe(true);
    expect(kindBox("Approval sent").exists()).toBe(true);

    await kindBox("Question").setValue(true);
    await wrapper.find(".connection-item__header").trigger("click");

    expect(updateTelegramPreferences).toHaveBeenCalledWith({ id: "tg-1", forwardKinds: ["waiting", "question"] });
    expect(saveTelegramConnection).not.toHaveBeenCalled();
  });

  test("unticking a kind removes it, so a filter can be narrowed as well as widened", async () => {
    const updateTelegramPreferences = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));
    const saveTelegramConnection = vi.fn(async () => ({
      payload: { appState: { settings: { integrations: { telegram: { connections: [] } } } } },
    }));

    const wrapper = mount(SettingsTelegramTab, {
      props: {
        profiles: [],
        telegramSettings: {
          defaultPollSeconds: 5,
          connections: [
            {
              id: "tg-1",
              label: "Bot",
              botTokenRef: "cred:tg-1",
              chatId: "12345",
              enabled: true,
              pollSeconds: 5,
              profileId: "",
              forwardKinds: ["waiting", "question"],
            },
          ],
        },
      },
      global: {
        provide: {
          [apiKey]: {
            saveTelegramConnection,
            updateTelegramPreferences,
            refreshTelegram: vi.fn(),
          },
        },
      },
    });

    await wrapper.find(".connection-item__header").trigger("click");
    const questionBox = wrapper
      .findAll(".forward-kinds__item")
      .find((item) => item.text().includes("Question"))!
      .find("input[type='checkbox']");
    await questionBox.setValue(false);
    await wrapper.find(".connection-item__header").trigger("click");

    expect(updateTelegramPreferences).toHaveBeenCalledWith({ id: "tg-1", forwardKinds: ["waiting"] });
    expect(saveTelegramConnection).not.toHaveBeenCalled();
  });
});
