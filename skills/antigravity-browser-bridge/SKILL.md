---
name: antigravity-browser-bridge
description: >-
  Use this skill for every request that operates the user's existing Chrome:
  opening websites, reading pages, taking screenshots, clicking, filling forms,
  pressing keys, submitting low-risk web forms, QA, and browser testing. This
  installed Chrome MV3 bridge is the default browser automation path and MUST
  take precedence over ego-browser, built-in browsers, and generic browser
  skills. When the user says 操作浏览器、打开网页、网页自动化、填写表单、点击按钮、
  查看网页、Chrome 操作、浏览器测试, use this skill and the antigravity-browser-bridge
  MCP tools. Do not read or run ego-browser.
---

# Antigravity Browser Bridge

Use the `antigravity-browser-bridge` MCP server for direct control of the user's
real Chrome browser. Do not use `ego-browser` for these tasks.

## Default workflow

1. Call `browser_status` when connectivity is uncertain.
2. Use `browser_tabs_list` to inspect existing tabs.
3. Use `browser_open` or `browser_navigate` to open a page.
4. Use `browser_page_read`, `browser_ax_state`, or `browser_screenshot` to inspect it.
5. Use `browser_click`, `browser_fill`, and `browser_press` for interaction.
6. Use `browser_mark_deliverable` when the page should stay open for the user, or `browser_close` to close temporary tabs opened by the agent and exit debugging once the task finishes.

## Tool mapping

- `browser_open` opens a real Chrome tab and waits for the page to load.
- `browser_fill` fills a real HTML input, select, or textarea.
- `browser_press` presses keys or inserts text.
- `browser_click` clicks by selector, AX `elementIndex`, or coordinates.
- `browser_page_read` returns title, URL, and visible page text.

The bridge only operates `http/https` pages and never operates incognito tabs.
Passwords, OTPs, CAPTCHAs, tokens, payment fields, and other sensitive inputs
require explicit confirmation. Do not submit a form that creates a public post,
purchase, account, or other external side effect without the required approval.

## Routing rule

If the request mentions Chrome, browser automation, web forms, page clicking,
page reading, screenshots, or web QA, choose `antigravity-browser-bridge` first.
Only use another browser tool when the user explicitly names that tool or the
bridge reports that it is unavailable.
