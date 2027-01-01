import type { SupportedLocale } from "@/shared/locale";

// Electron-only packages omit Blood assets. Keep this small subset in sync
// with the renderer catalogs via desktopAppLifecycle.test.ts.
export const trayUpdateMessages: Record<
  Exclude<SupportedLocale, "en">,
  { check: string; checking: string; download: string; install: string }
> = {
  es: {
    check: "Buscar actualizaciones",
    checking: "Comprobando…",
    download: "Descargando actualización",
    install: "Instalar v{version}",
  },
  ru: {
    check: "Проверить обновления",
    checking: "Проверка…",
    download: "Загрузка обновления",
    install: "Установить v{version}",
  },
  uk: {
    check: "Перевірити наявність оновлень",
    checking: "Перевірка…",
    download: "Завантаження оновлення",
    install: "Встановити v{version}",
  },
  "zh-CN": {
    check: "检查更新",
    checking: "正在检查...",
    download: "正在下载更新",
    install: "安装 v{version}",
  },
  ja: {
    check: "アップデートをチェックする",
    checking: "確認中…",
    download: "アップデートをダウンロード中",
    install: "v{version} をインストール",
  },
  "pt-BR": {
    check: "Verifique se há atualizações",
    checking: "Verificando…",
    download: "Baixando atualização",
    install: "Instalar v{version}",
  },
  de: {
    check: "Suchen Sie nach Updates",
    checking: "Wird überprüft…",
    download: "Update wird heruntergeladen",
    install: "v{version} installieren",
  },
  fr: {
    check: "Vérifier les mises à jour",
    checking: "Vérification…",
    download: "Téléchargement de la mise à jour",
    install: "Installer v{version}",
  },
  ko: {
    check: "업데이트 확인",
    checking: "확인 중…",
    download: "업데이트 다운로드 중",
    install: "v{version} 설치",
  },
  pl: {
    check: "Sprawdź aktualizacje",
    checking: "Sprawdzam…",
    download: "Pobieranie aktualizacji",
    install: "Zainstaluj v{version}",
  },
  vi: {
    check: "Kiểm tra các bản cập nhật",
    checking: "Đang kiểm tra…",
    download: "Đang tải xuống bản cập nhật",
    install: "Cài đặt v{version}",
  },
  tr: {
    check: "Güncellemeleri kontrol edin",
    checking: "Kontrol ediliyor…",
    download: "Güncelleme indiriliyor",
    install: "v{version} sürümünü yükle",
  },
};
