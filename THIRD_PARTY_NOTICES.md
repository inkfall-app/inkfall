# Third-party notices / 第三方声明

Inkfall 本身以 MIT 许可证发布（见根目录 `LICENSE`）。下面这些部分来自别的开源项目，按各自的许可证使用。

## 1. deepseek-ai/chat-demo（MIT）

`web/` 最初导入自 deepseek-ai/chat-demo v0.1.1，之后在本仓库里大幅修改。
许可证原文见 [`web/LICENSE`](web/LICENSE)（Copyright (c) 2026 DeepSeek）。
Inkfall 不是 DeepSeek 的官方产品，也与 DeepSeek 没有关联。

## 2. NousResearch/hermes-agent（MIT）

技能库与整理（`server/skills.mjs`、`server/tools/skills.mjs`）和对话复盘（`server/review.mjs`）
的结构和规则参照 hermes-agent v0.23.6 的 skill_manager_tool / skills_tool / curator / background_review，
用 JavaScript 精简重写。许可证原文如下：

```
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 3. 字体（SIL Open Font License 1.1）

- 霞鹜文楷 LXGW WenKai：`web/src/fonts/LXGWWenKai-Regular.ttf`，许可证见 `web/src/fonts/OFL-LXGWWenKai.txt`
- JetBrains Mono：`web/src/fonts/JetBrainsMono-wght.ttf`，许可证见 `web/src/fonts/OFL-JetBrainsMono.txt`

## 4. npm 依赖

前端和桌面版的依赖见 `web/package.json`、`desktop/package.json`，各自的许可证随包分发。后端（`server/`）不用第三方 npm 包。

PDF 附件用 Mozilla pdf.js（`pdfjs-dist`，Apache License 2.0）。前端产物里的 `pdfjs/` 目录（worker、字体映射表 cmaps、图片解码器 wasm）原样来自该包，
许可证原文随附在 `pdfjs/LICENSE`；wasm 解码器（OpenJPEG、JBIG2、QCMS、QuickJS）各自的许可证在 `pdfjs/wasm/LICENSE_*`。
