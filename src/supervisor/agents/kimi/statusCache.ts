// v79 refreshes the permission posture as well as v78's thinking controls.
// `update.latestVersionUrls` needs no bump: the probe reads the live adapter,
// and a cached `update` without it still resolves to the installer.
// v89 declares Ask When Needed (`yolo` / Chat `never`) as the Auto posture.
export const kimiStatusCachePolicy = { kind: "kimi", minimumVersion: 89 };
