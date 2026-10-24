"""Supervise one application job without shell interpolation or interactive prompts."""
import argparse
import ctypes
import os
from pathlib import Path
import subprocess
import threading
from common import HERE, PYTHON, read

def watch_parent(pid):
    # Hold a handle to this exact Node process (not a reusable PID). All descendants
    # are stopped if the dashboard server exits, including Windows venv redirectors.
    if os.name != 'nt':
        return
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel.OpenProcess(0x00100000, False, pid)
    if not handle:
        raise RuntimeError('The dashboard process is no longer available.')
    def wait():
        kernel.WaitForSingleObject(handle, 0xFFFFFFFF)
        kernel.CloseHandle(handle)
        subprocess.run(['taskkill', '/pid', str(os.getpid()), '/t', '/f'], creationflags=subprocess.CREATE_NO_WINDOW)
    threading.Thread(target=wait, daemon=True).start()

def main(request):
    watch_parent(request['parentPid'])
    run = Path(request['run']).resolve()
    action = request['action']
    def execute(script, *args, python=PYTHON):
        subprocess.run([str(python), '-u', str(HERE / script), *map(str, args)], cwd=HERE, check=True)
    if action == 'prepare':
        if request.get('calibration'):
            execute('export_capture.py', '--session', request['session'], '--calibration', request['calibration'], '--run', run,
                    '--downscale', request['downscale'], python=request['calibrationPython'])
            dataset = run / 'calibrated/dataset'
        else:
            dataset = request.get('dataset')
        args = ['--session', request['session'], '--run', run]
        if dataset:
            args += ['--dataset', dataset]
        execute('prepare.py', *args)
        # Persist the chosen display orientation. Pixel coordinates for SAM are in
        # the displayed image; generated masks rotate back to original image space.
        from common import write
        manifest = read(run / 'manifest.json')
        manifest['upright_quarter_turns'] = request['turns']
        write(run / 'manifest.json', manifest)
    elif action in ('masks', 'preview'):
        if not (run / 'prompts.json').is_file():
            raise ValueError('Select the subject in every camera before generating masks.')
        execute('masks.py', '--run', run, *(['--preview'] if action == 'preview' else []))
    elif action == 'train':
        execute('train_worker.py', '--run', run)
    elif action == 'viewer':
        execute('viewer.py', '--run', run, '--port', request['port'], '--status-path', request['statusPath'], '--launch-id', request['jobId'])
    else:
        raise ValueError('Unknown AT-GS action.')

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--request', required=True)
    main(read(parser.parse_args().request))
