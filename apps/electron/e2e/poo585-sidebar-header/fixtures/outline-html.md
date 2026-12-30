# 发布笔记 v7

这一版发布了侧栏顶部的两行重排与内嵌内容的安全渲染。

## 内嵌 HTML 段落

下面是一段内嵌 HTML（div / em / 带内联样式的块）：

<div style="border:1px solid #ddd; padding:8px; border-radius:6px;">
  <em>内嵌 HTML 片段</em>：所见即所得必须<strong>原样保留</strong>这段标记，
  切回源码后逐字节相等。
</div>

## 行内标签

行内也有 <code>code</code>、<kbd>kbd</kbd> 与 <mark>mark</mark> 三种标签。

## 注释形态

<!-- 这是一条 HTML 注释，往返后仍应是注释而非正文 -->

## 脚本反例段

下面这行必须按安全形态显示（转义文本），绝不执行：

<script>window.__poo585ScriptRan = true;</script>

<script>alert("never")</script>

## 收尾

正文在脚本段之后仍然完整：图片查看器合并缩放、PDF 真实 200%、
Markdown 往返不丢内容。
