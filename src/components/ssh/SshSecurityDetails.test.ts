import { mount } from "@vue/test-utils";
import { describe, expect, test } from "vitest";
import SshSecurityDetails from "./SshSecurityDetails.vue";

describe("SSH security details", () => {
  test("reports the observed algorithms separately for each hop", () => {
    const hop = {
      hostKey: "ssh-ed25519",
      verification: "known" as const,
      fingerprint: "SHA256:sample",
      inboundCipher: "aes256-ctr",
      outboundCipher: "aes256-ctr",
    };
    const wrapper = mount(SshSecurityDetails, {
      props: {
        security: {
          mode: "ssh2",
          requireHybridKex: false,
          requireMlDsa: false,
          hops: [
            { ...hop, kex: "curve25519-sha256" },
            { ...hop, kex: "mlkem768x25519-sha256" },
          ],
        },
      },
    });
    const [jump, target] = wrapper.findAll("section");
    expect(jump.text()).toContain("Classical key exchange");
    expect(target.text()).toContain("Hybrid key exchange");
    expect(target.text()).toContain("SHA256:sample");
    expect(target.text()).toContain("Matched a saved key");
    wrapper.unmount();
  });
  test("does not claim negotiated security from external client flags", () => {
    const wrapper = mount(SshSecurityDetails, {
      props: { security: { mode: "system-ssh", requireHybridKex: true, requireMlDsa: true } },
    });
    expect(wrapper.text()).toContain("does not report negotiated algorithms");
    expect(wrapper.find("section").exists()).toBe(false);
    wrapper.unmount();
  });
});
