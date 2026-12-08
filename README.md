# Rclone Sync

Rclone Sync 是一个 Dopame OS 应用，把 rclone 的远端管理、目录浏览、同步执行与传输历史放进一个可视化界面。应用同时提供 4 个供总管 AI 直接调用的 action，以及同步预演、排除规则、同步计划、传输报告导出 4 个新增功能。

> 状态：迁移开发中。本文件会在功能完成并通过实测后更新为最终版本。当前提交仅作为比赛要求的早期 checkpoint。

## 外部程序打包（计划）

- 工具：rclone（官方 stable 版本，MIT License）
- 来源：https://downloads.rclone.org/
- 存放：`vendor/rclone/<platform>/rclone`，后端使用随包路径启动，不依赖系统 PATH
- 其他平台：`scripts/fetch-tools.mjs` 下载对应平台二进制并校验 SHA-256
- 版本、校验值与更新方法将在最终 README 中如实补齐

## 计划中的核心功能

1. 新建本地目录远端（名称 + 本地目录，调用 rclone `config/create`）
2. 浏览远端文件与目录（进入子目录、返回上级、显示大小与修改时间）
3. 目录同步并实时显示进度（字节、速度、当前文件、ETA，来自 rclone 真实统计）
4. 传输历史与错误详情

## 计划中的 actions

`create_local_remote`、`list_remote`、`sync_directory`、`get_transfer_status`

## 计划中的新功能

1. 同步预演（rclone dry-run diff）
2. 排除规则编辑器
3. 应用内同步计划（手动/定时）
4. 传输报告导出（CSV/JSON）

## 开发命令

```sh
export PATH="$HOME/.acdev/bin:$PATH"
bun install
acdev doctor
acdev dev --headless
acdev check
acdev build
acdev test
```
