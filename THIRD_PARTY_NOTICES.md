# Optional third-party components

This SDK tarball does not bundle third-party JavaScript, WASM, the brainCUT reference editor, or fixture media. The separate MP4 entry point imports optional npm peers:

| Peer | Version | Package license | Upstream |
| --- | --- | --- | --- |
| `mediabunny` | 1.55.3 | MPL-2.0 | [Mediabunny](https://github.com/Vanilagy/mediabunny) |
| `@mediabunny/aac-encoder` | 1.55.3 | MPL-2.0 | [AAC encoder](https://github.com/Vanilagy/mediabunny/tree/main/packages/aac-encoder) |

The AAC peer includes a WebAssembly build of FFmpeg's AAC encoder. Consult the [upstream build and licensing notes](https://github.com/Vanilagy/mediabunny/blob/main/packages/aac-encoder/README.md) and applicable FFmpeg terms if you distribute or bundle the peer or its WASM. Keep upstream notices, check corresponding-source obligations, and review codec patent considerations for your use and distribution. The SDK license is not a license for third-party code or codecs.
