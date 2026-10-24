"""Run the official canonical trainer with atomic checkpoint publication."""
import os
import runpy
import sys
from common import REPO
from atomic_outputs import install
os.chdir(REPO)
sys.path.insert(0, str(REPO))
from scene import GaussianModel
install(GaussianModel)
runpy.run_path(str(REPO / 'train_static.py'), run_name='__main__')
