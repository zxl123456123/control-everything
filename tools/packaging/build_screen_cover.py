"""Build the standalone Windows screen cover in an explicit local directory."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from build_desktop_window import compiler_environment, sha256


ROOT = Path(__file__).resolve().parents[2]
SOURCE_DIR = ROOT / 'native/desktop/screen-cover'
CORE_SOURCES = tuple(SOURCE_DIR / name for name in ('display_topology.cpp', 'password.cpp', 'overlay.cpp'))
MANIFEST = SOURCE_DIR / 'screen_cover.manifest'
EXECUTABLE = 'ScreenCover.exe'
RECEIPT = 'screen-cover-build.json'
BUILD_INPUTS = (*CORE_SOURCES, SOURCE_DIR / 'main.cpp', SOURCE_DIR / 'display_topology.h',
                SOURCE_DIR / 'password.h', SOURCE_DIR / 'overlay.h', MANIFEST,
                Path(__file__).resolve(), ROOT / 'tools/packaging/build_desktop_window.py')


def new_output(path, owner):
    if not path.is_absolute() or path.exists() or path.is_symlink():
        raise ValueError('an absolute, unused output directory is required')
    output = path.resolve()
    if output == owner or not output.is_relative_to(owner) or output.exists():
        raise ValueError('output must be a new directory inside ' + str(owner))
    return output


def compile_native(executable, sources, *, manifest=None, subsystem='CONSOLE', log=None):
    objects = executable.parent / 'obj'
    objects.mkdir()
    env = compiler_environment()
    cl = Path(env['VCToolsInstallDir']) / 'bin/Hostx64/x64/cl.exe'
    toolchain = {'msvc': env['VCToolsVersion'], 'sdk': env['WindowsSDKVersion'].rstrip('\\/')}
    if not cl.is_file() or not all(toolchain.values()):
        raise ValueError('missing x64 MSVC or Windows SDK')

    # Keep compilation scratch files and inherited tool options within this build's control.
    for name in tuple(env):
        if name.upper() in {'CL', '_CL_', 'LINK', '_LINK_', 'TEMP', 'TMP', 'TMPDIR'}:
            del env[name]
    env.update(TEMP=str(objects), TMP=str(objects), TMPDIR=str(objects))

    link = ['/link', '/SUBSYSTEM:' + subsystem, '/MACHINE:X64', 'User32.lib', 'Gdi32.lib',
            'Comctl32.lib', 'Advapi32.lib', 'Bcrypt.lib']
    if manifest is not None:
        link.extend(['/MANIFEST:EMBED', '/MANIFESTUAC:NO', '/MANIFESTINPUT:' + str(manifest)])
    command = [cl, '/nologo', '/std:c++17', '/W4', '/WX', '/O2', '/MT', '/EHsc', '/utf-8',
               '/DUNICODE', '/D_UNICODE', '/I' + str(SOURCE_DIR), '/Fe:' + str(executable),
               *sources, *link]
    subprocess.run(command, cwd=objects, env=env, stdout=log,
                   stderr=subprocess.STDOUT if log is not None else None, check=True)
    return toolchain


def build(path):
    output = new_output(path, ROOT / 'work')
    task = os.environ.get('CE_TASK_WORK_DIR')
    if task:
        new_output(output, Path(task).resolve(strict=True))
    hashes = {file.relative_to(ROOT).as_posix(): sha256(file) for file in BUILD_INPUTS}
    output.mkdir(parents=True)
    executable = output / EXECUTABLE
    toolchain = compile_native(executable, (SOURCE_DIR / 'main.cpp', *CORE_SOURCES),
                               manifest=MANIFEST, subsystem='WINDOWS')
    if any(sha256(ROOT / name) != digest for name, digest in hashes.items()):
        raise ValueError('build inputs changed during compilation')
    receipt = {'schema': 1, 'sources': hashes, 'toolchain': toolchain,
               'files': {EXECUTABLE: sha256(executable)}}
    (output / RECEIPT).write_text(json.dumps(receipt, indent=2) + '\n', encoding='utf-8')
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(build(args.output)))
        return 0
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f'screen_cover_build_failed: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
