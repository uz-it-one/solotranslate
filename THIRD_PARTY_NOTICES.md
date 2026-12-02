# Third-party notices

| Component | Where | License | Source |
|---|---|---|---|
| Firefox Translations (ported code) | `extension/src/**` files marked "Ported from" | MPL-2.0 | https://github.com/mozilla-firefox/firefox (`toolkit/components/translations`) |
| Bergamot translator WASM + glue | `extension/vendor/bergamot/` | MPL-2.0 | https://github.com/mozilla/translations (`inference/`), distributed via Mozilla Remote Settings `translations-wasm-v2`; glue from the Firefox tree. See `BUILD_INFO.json`. |
| Marian NMT (compiled into the WASM) | `extension/vendor/bergamot/bergamot-translator.wasm` | MIT | https://github.com/browsermt/marian-dev |
| SentencePiece (compiled into the WASM) | same | Apache-2.0 | https://github.com/google/sentencepiece |

Translation models are not bundled. They are selected from Mozilla's Remote
Settings (`translations-models-v2`) and downloaded at runtime from Mozilla's
public model bucket (`moz-fx-translations-data--303e-prod-translations-data`),
which the mozilla/translations project distributes under MPL-2.0. Attribution
is shown in the extension's options page.
