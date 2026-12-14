<template>
  <div class="mobile-store-link">
    <img
      v-if="qrDataUrl"
      :src="qrDataUrl"
      alt="Scan to download strIDEterm Mobile for iPhone, iPad or Android"
      class="mobile-store-link__qr"
    />
    <div class="mobile-store-link__text">
      <strong>Get strIDEterm Mobile</strong>
      <p>Scan the QR code with your iPhone, iPad or Android device to open its app store.</p>
      <div class="mobile-store-link__links">
        <a :href="APP_STORE_URL" target="_blank" rel="noopener noreferrer">Download on the App Store</a>
        <a :href="GOOGLE_PLAY_URL" target="_blank" rel="noopener noreferrer">Get it on Google Play</a>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { QR_COLORS_FOR_SCANNING, useQrCode } from "../../composables/useQrCode.js";

const MOBILE_DOWNLOAD_URL = "https://strideterm.com/mobile/get/";
const APP_STORE_URL = "https://apps.apple.com/app/id6843077559";
const GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=com.strideterm.mobile";

const { qrDataUrl } = useQrCode(ref(MOBILE_DOWNLOAD_URL), QR_COLORS_FOR_SCANNING, 4);
</script>

<style scoped>
.mobile-store-link {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 12px;
  background: rgba(var(--tint), 0.04);
  border-left: 3px solid var(--accent);
  border-radius: 4px;
  font-size: 13px;
  line-height: 1.5;
}

.mobile-store-link__qr {
  flex: none;
  image-rendering: pixelated;
  background: white;
  padding: 6px;
  border-radius: 6px;
}

.mobile-store-link__text {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.mobile-store-link__text p {
  margin: 0;
  color: var(--muted);
}

.mobile-store-link__links {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
}

.mobile-store-link__links a {
  color: var(--accent);
  font-weight: 600;
}

@media (max-width: 520px) {
  .mobile-store-link {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
