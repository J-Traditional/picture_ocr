Web 版新增可选的自托管镜像。将 Web 版和镜像服务部署在自己的电脑、服务器或 NAS 上后，可在「存储设置」中启用。默认关闭，继续在本机使用的用户无需更改设置。

- 首次使用可全量同步已有系统，之后的修改会自动同步。断网时仍可在本机保存，重新连接后可手动补传。
- 可通过只读管理页查看系统和下载截图原图。本机删除系统不会删除远端副本，恢复时只补回本机缺失的系统。
- 远端版本有冲突时不会直接覆盖。同步和恢复时会校验截图，避免把缺图的系统当作完整副本。

镜像服务需要[按说明单独部署](https://github.com/galact-byte/picture_ocr/blob/v0.13.5/ops/README.md)，不包含在 Windows Web 压缩包或桌面版中。镜像不保留完整的历史版本，请继续保留独立备份。

感谢 [@J-Traditional](https://github.com/J-Traditional) 在 [PR #1](https://github.com/galact-byte/picture_ocr/pull/1) 中贡献自托管镜像和管理页。
