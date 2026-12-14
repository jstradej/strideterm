import { describe, expect, test } from "vitest";
import { mount } from "@vue/test-utils";
import AutomationEventContext from "./AutomationEventContext.vue";

function exampleOf(source: "github" | "azure-devops" | "gitlab" | "gitea") {
  const wrapper = mount(AutomationEventContext, { props: { source, kinds: ["pr-new"] } });
  return { wrapper, event: JSON.parse(wrapper.find("pre code").text())[0] };
}

describe("AutomationEventContext sample URL per provider", () => {
  test.each([
    ["github", "https://github.com/example/repository/pull/42"],
    ["gitea", "https://gitea.example.com/owner/repo/pulls/42"],
    ["azure-devops", "https://dev.azure.com/example/project/_git/repository/pullrequest/42"],
    ["gitlab", "https://gitlab.com/example-group/repository/-/merge_requests/42"],
  ] as const)("%s", (source, url) => {
    expect(exampleOf(source).event.pr.webUrl).toBe(url);
  });

  test("gitlab words the instructions as a merge request", () => {
    const { wrapper } = exampleOf("gitlab");
    expect(wrapper.text()).toContain("example-group/repository");
  });

  test("uses the Gitea issue URL and tool in the event sample and prompt", async () => {
    const wrapper = mount(AutomationEventContext, { props: { source: "gitea", kinds: ["issue-new"] } });
    expect(JSON.parse(wrapper.find("pre code").text())[0]).toMatchObject({
      issue: { host: "gitea.example.com", webUrl: "https://gitea.example.com/example/ideas/issues/17" },
    });
    expect(wrapper.text()).toContain("gitea_get_issue");
    await wrapper.get("button[title^='Insert instructions']").trigger("click");
    expect(wrapper.emitted("insert-reference")).toEqual([[expect.stringContaining("gitea_get_issue")]]);
  });
});
