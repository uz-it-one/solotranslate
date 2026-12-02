# Bergamot for Chrome

[한국어](README.md) | [English](README-en.md) | **日本語**

## 概要

Bergamot for Chrome は、Firefox のオンデバイス翻訳機能を Chrome に移植した拡張機能です。Bergamot+Marian 翻訳エンジンがコンピューター上で直接翻訳するため、ウェブページを外部に送信しません。

- ウェブページ全体を翻訳します。
- 必要な言語だけを選んでダウンロードします。Marian 翻訳モデルを使います。
- ツールバーのボタン、ページの右クリックメニュー、ショートカット `Alt+Shift+T` を使えます。
- 指定した言語やサイトのページを開いたときに自動で翻訳できます。
- 設定でブラウザ内蔵の翻訳の提案をオフにして、この拡張機能で翻訳できます。
- UI 言語は韓国語、英語、日本語に対応しています。

## Chrome ウェブストア

[![Chrome ウェブストアからインストール](https://img.shields.io/badge/Chrome%20%E3%82%A6%E3%82%A7%E3%83%96%E3%82%B9%E3%83%88%E3%82%A2-%E3%82%A4%E3%83%B3%E3%82%B9%E3%83%88%E3%83%BC%E3%83%AB-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/EXTENSION_ID) <!-- TODO: ウェブストア公開後に EXTENSION_ID を実際の ID に置き換える -->

## ビルドガイド

### 必要なもの

- Node.js 24 以降、npm
- テスト用ブラウザ: Playwright 内蔵の Chromium（`npm run test:setup` でインストール）

### ビルドとインストール

```sh
npm install
npm run build            # リリースビルド -> build/extension
npm run package          # リリースパッケージ -> dist/bergamot4chrome-<バージョン>.zip（ウェブストアのポリシーチェック付き）
```

1. Chrome で `chrome://extensions` を開き、**デベロッパー モード**をオンにします。
2. **パッケージ化されていない拡張機能を読み込む**を押して、`build/extension` フォルダを選びます。
3. 拡張機能の設定ページで、使う言語の言語パックをダウンロードします。
4. 翻訳したいページでツールバーのボタンを押します。

リリースビルドは、デバッグコード（`// DEBUG-BEGIN` ～ `// DEBUG-END` ブロック）を取り除いた状態で作られます。`npm run package` は、デバッグコードやテストページが残っているとエラーを発生させます。

### Firefox ソースの更新

Firefox から取り込んだコードは、`upstream/firefox/` の原本と、`CHROME-PORT:` コメントで示した変更点で管理します。

```sh
FIREFOX_SHA=<新しい sha> scripts/fetch-firefox-sources.sh   # upstream/ の原本を更新
node scripts/port-upstream.mjs                               # CHROME-PORT の変更点を再適用
scripts/vendor-engine-prebuilt.sh                            # 対になるエンジンの wasm とグルーコード
NODE_USE_ENV_PROXY=1 node scripts/snapshot-registry.mjs      # 同梱の言語パック一覧スナップショット
NODE_USE_ENV_PROXY=1 node scripts/resolve-model-locations.mjs
```

### プロジェクト構成

| パス | 内容 |
|---|---|
| `extension/` | 拡張機能（manifest、ソース、翻訳エンジン） |
| `extension/vendor/bergamot/` | Bergamot WASM と emscripten グルーコード。対で固定（`BUILD_INFO.json` を参照） |
| `upstream/firefox/` | 移植の基準となる Firefox の原本ソース |
| `scripts/` | ソース取得、エンジン準備、ビルド、パッケージ化のスクリプト |
| `tests/` | 単体テストとブラウザ（e2e）テスト |

### 開発ドキュメント

- [CHANGELOG.md](CHANGELOG.md): バージョンごとの変更履歴

## デバッグガイド

### テストビルド

```sh
npm run build -- --test  # テストビルド -> build/extension-test
```

テストビルドは、リリースビルドに次のものを加えたものです。

- デバッグコード: ログレベルの切り替え、モックエンジン、DevTools 用のエンジン状態確認
- テストページ（`test/harness.html`）と `models-cache/` のローカル言語パック
- すべてのサイトへのアクセス権限（自動テスト用）

`build/extension-test` をパッケージ化されていない拡張機能として読み込むと、以下のツールを使えます。

### テストページのコンソール

`chrome-extension://<拡張機能 ID>/test/harness.html` を開き、DevTools コンソールで `t` オブジェクトを使います。

```js
await t.install(["en-ko-base"]);                                        // models-cache の言語パックをすぐにインストール
await t.translateTab("example.com", "en", "ko", { logLevel: "Debug" }); // URL の一部でタブを探して翻訳、ログレベルを指定
await t.tabStatus("example.com");                                       // タブの翻訳の進行状況
await t.engineSettings();                                               // エンジン設定（ワーカー数など）
await t.offscreenStatus();                                              // エンジンプールとダウンロードの状態
await t.saveSettings({ mockEngine: true });                             // モックエンジン: テキストを大文字にしてパイプラインだけを確認
```

- ログレベルは `All`、`Trace`、`Debug`、`Info`、`Log`、`Warn`、`Error`、`Off` から選びます。
- ログは、翻訳中のページの DevTools コンソールに `Translations:` という接頭辞付きで表示されます。

### 拡張機能の各部分を調べる

`chrome://extensions` の拡張機能カードから、各部分の DevTools を開きます。

| 部分 | 開く場所 | 調べるもの |
|---|---|---|
| Service Worker | **Service Worker** のリンク | メッセージ処理、言語パック一覧、タブのセッション |
| 翻訳エンジン（offscreen ドキュメント） | **ビューを検証: offscreen.html**（翻訳中に表示） | コンソールで `b4cEngineHost.snapshot()` を実行してエンジンプールの状態を確認 |
| ページ翻訳レイヤー | 翻訳中のページの DevTools | コンソールのログ、翻訳されたノード |

### 自動テスト

```sh
npm run test:setup                                      # テスト用に Playwright 内蔵の Chromium をインストール（初回のみ）
npm run fetch-test-models -- en-ko ko-en en-ja ja-en   # テスト用の言語パックを models-cache/ にダウンロード
npm test                                                # 単体テスト + 移植変更点のチェック + ブラウザテスト
```

- ブラウザテストは Playwright 内蔵の Chromium（Chrome for Testing）で実行します。Playwright が OS に合ったブラウザをインストールします。
- 別の Chromium ベースのブラウザでテストするには、`CHROME_PATH` に実行ファイルのパスを指定します。
- ヘッドレスモードで実行するには `HEADLESS=1` を付けます。
- テストは機能、翻訳パイプライン、セキュリティの検証で構成されています。

## ライセンス

[MPL-2.0](LICENSE)

- Firefox から取り込んだファイルは、MPL-2.0 のヘッダーと元の場所（`Ported from mozilla-firefox/firefox@<sha>:<path>`）を保持しています。
- 翻訳エンジンとともに使うコンポーネントのライセンスは [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
- 言語パックは、Mozilla の [mozilla/translations](https://github.com/mozilla/translations) プロジェクトが MPL-2.0 で配布している翻訳モデルです。
- この拡張機能は、Mozilla の公開ソースとモデルを使った独立したプロジェクトです。
