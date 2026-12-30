# Windows Hermes launcher: Space name and pane CWD

Distlib's Windows executable launcher moves its own CWD to the user's Temp directory while the child Hermes interpreter remains in the intended workspace. Herdr Core 0.1.23 used the launcher as the foreground process; Herdr Desktop therefore derived Space name, pane header, and the next tab's default folder from Temp. The same issue reproduced from the native launcher and manual PowerShell launch. A manual Space rename alone cannot fix the pane folder or future Spaces.

The local patch to upstream Herdr Core tag v0.1.23 (`d21484342a1431b018f41e753b328ad049983649`) is saved as `docs/herdr-core-v0.1.23-hermes-workspace.patch`. It uses the authenticated OSC 7577 resume owner of a confirmed Hermes launcher (or resume helper), with matching live process identities, to read the interpreter CWD. The launcher PID and process identity remain unchanged. Missing or ambiguous owner evidence falls back to the existing foreground behavior. No custom shell `-Command` is installed; this preserves native resume.

Build (Windows MSVC, upstream checkout, initialized Ghostty submodule, Zig 0.16.0): `cargo build --locked -p herdr-core --bin herdr-core`. Test: `cargo test --locked -p herdr-core --lib foreground_owner_requires_unique_live_choice_under_foreground_pid`, and `cargo test --locked -p herdr-core --test windows hermes_launch_keeps_the_project_folder_as_foreground_cwd -- --nocapture` with `HC_HERMES_QA_LAUNCHER` and `HC_HERMES_QA_PROFILE` pointing to the verified launcher and isolated fixture profile. Keep all test core state private inside the Windows user profile and preserve the stock PowerShell configuration.

## Verification

- RED: a new unnamed Space with stock Hermes launcher was `Temp`; launching Python directly used `Launcher Project`.
- GREEN: patched core passed the unit witness test and Windows e2e test (menu-equivalent, direct executable, manual shell). Both installed launcher aliases passed separate isolated UI probes. A saved fixture session retained the same Space/terminal/session ID across an isolated core stop/start.
- Installed via the supported `herdr-core.exe update --from` local artifact path, without stopping the active core/holder. Before/after readback preserved all 35 live terminal addresses and PIDs. Both installed EXE aliases match the tested artifact hash.
- Real installed Herdr Personal verification: create unnamed disposable Space `F:/Projects/Launcher Project Check`, start ordinary PowerShell, run the regular Hermes launcher with QA profile and project path, then create a tab without supplying a folder. Sidebar, pane header, and inherited next tab folder all match the project. Screenshot `.qa/installed-launcher-cwd.png`; probe `.qa/verify-installed-hermes-cwd.py`. Disposable Space closed; original Space/tab/pane preserved.

## Rollback / updates

Keep a private backup of the original installed binary and the patched artifact. The supported rollback is to use the original binary as the `--from` source on the installed `herdr-core.exe update` command (after checking live state and with authorization); it reintroduces the Temp bug. Official core updates may replace the local patch. Verify whether upstream includes the fix before updating; do not disable the update mechanism. Retained old holders are not terminated to activate patches. Host reboot after this installation has not been exercised.
