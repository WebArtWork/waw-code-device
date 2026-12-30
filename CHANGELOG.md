# @wawjs/waw-code-device

## 0.6.0

### Minor Changes

- [#16](https://github.com/WebArtWork/waw-code-device/pull/16) [`50c86bf`](https://github.com/WebArtWork/waw-code-device/commit/50c86bfa530127eb8da8b23d4caab6884eb2127e) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Agents know the project: a session gets copies of the project's GitHub repositories, and the agent chooses the right one. `waw-code-device approvals off` lets agents work in your projects without asking. The device shows whether it is signed in to GitHub (`waw-code-device github` signs in) and posts comments that you write in wawCode. A turn no longer ends after 5 quiet minutes.

## 0.5.1

### Patch Changes

- [#14](https://github.com/WebArtWork/waw-code-device/pull/14) [`9ea7ad4`](https://github.com/WebArtWork/waw-code-device/commit/9ea7ad4bca8b3a5f804d2dcf18123805414422f9) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Commands wait as long as an install needs: `waw-code-device ollama` said "The device does not run" after 5 minutes on a slow connection, while the download went on.

## 0.5.0

### Minor Changes

- [#13](https://github.com/WebArtWork/waw-code-device/pull/13) [`147031e`](https://github.com/WebArtWork/waw-code-device/commit/147031e85c937b9411a914ef170e3f50c101d402) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - A linked agent says which model it runs, so that the wawCode app can keep the model that wrote the code from reviewing it.

- [#10](https://github.com/WebArtWork/waw-code-device/pull/10) [`529e9da`](https://github.com/WebArtWork/waw-code-device/commit/529e9daef4edb42252810fd4440e85c044073c4d) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Local models: all five versions of waw LLM Qwen (3.5 0.8B, 2B, 4B, 9B and Qwen 4 35B). The device looks at the memory, processor, graphics card and disk of the computer and suggests one; `waw-code-device model qwen` installs it. waw LLM Phi is not offered or shared any more; a downloaded one stays in Ollama.

- [#12](https://github.com/WebArtWork/waw-code-device/pull/12) [`fabbbfc`](https://github.com/WebArtWork/waw-code-device/commit/fabbbfc5fc1ccd7d760ad5713f11d861978d1947) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - waw LLM Qwen gets notes about the known weaknesses of its version, also as a shared model. After an update the installed models get the new notes without a download.

### Patch Changes

- [#10](https://github.com/WebArtWork/waw-code-device/pull/10) [`0175281`](https://github.com/WebArtWork/waw-code-device/commit/0175281ab9cbde8b335f7215ef771fcf9b07d719) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - After an update, `waw-code-device setup` on Windows and macOS replaces the older device that still runs.

## 0.4.0

### Minor Changes

- [#8](https://github.com/WebArtWork/waw-code-device/pull/8) [`1c01f3f`](https://github.com/WebArtWork/waw-code-device/commit/1c01f3fce84efd907b454728592d86d7130c4103) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Share a device with an organization: `waw-code-device organizations`, `share` and `unshare`. Its members can chat with the
  device's local models (waw LLM Phi and Qwen). Accounts, files, commands and sessions stay private.

## 0.3.0

### Minor Changes

- [#6](https://github.com/WebArtWork/waw-code-device/pull/6) [`fffb353`](https://github.com/WebArtWork/waw-code-device/commit/fffb353796390269307cf134c67c192e824c7a4a) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Code reviews from wawCode can run on a device: a prompt may be 70,000 characters, the device says so (`maxPrompt`), and another device of the account may refuse an approval also with remote approvals off.

## 0.2.0

### Minor Changes

- [#4](https://github.com/WebArtWork/waw-code-device/pull/4) [`33af03d`](https://github.com/WebArtWork/waw-code-device/commit/33af03d7a98e29fa3d2f67e64e249eaee0518b26) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Grok accounts: `waw-code-device add grok` adds a SuperGrok or X Premium+ subscription through the official Grok Build CLI, several accounts on one device.

## 0.1.0

### Minor Changes

- [#1](https://github.com/WebArtWork/waw-code-device/pull/1) [`739b790`](https://github.com/WebArtWork/waw-code-device/commit/739b790baf5782ea0b2646de106fea352bb6ea8c) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - First version: a computer or a Linux server becomes a wawCode device with several Codex and Claude accounts, their usage limits, approvals, wawCode itself and the waw LLM models, linked to your other devices.

### Patch Changes

- [#3](https://github.com/WebArtWork/waw-code-device/pull/3) [`1e4e7e4`](https://github.com/WebArtWork/waw-code-device/commit/1e4e7e485c7827e1dfe0f472d4683a0b8d47aa9a) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - The path of the `waw-code-device` command is written the way npm expects, so publishing gives no warning.
