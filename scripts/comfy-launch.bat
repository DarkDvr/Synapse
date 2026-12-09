@echo off
rem Synapse starts ComfyUI through a copy of this file, generated into data\comfy when a
rem render needs the renderer. The operator's own launchers are theirs: never edited, never
rem repointed. @COMFY_HOME@ and @COMFY_ARGS@ are filled from the config at launch.
rem
rem The console is hidden by Synapse (Start-Process -WindowStyle Hidden), so no pause:
rem it would keep an invisible window open after the renderer exits.
rem
rem --disable-auto-launch is not optional. --windows-standalone-build sets auto_launch to
rem true inside ComfyUI (comfy/cli_args.py), and only this flag, after it, turns the browser
rem back off. A portable launcher opens a page by design.
title Synapse - ComfyUI
set PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True
"@COMFY_HOME@\python_embeded\python.exe" -s "@COMFY_HOME@\ComfyUI\main.py" @COMFY_ARGS@ %*
