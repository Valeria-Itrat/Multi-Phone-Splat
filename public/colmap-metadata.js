function colmapInitializationLabel(backend) {
  const labels = {
    'pycolmap/fixed-pose-triangulation': 'FIXED-POSE TRIANGULATION',
    'pycolmap/refined-pose-triangulation': 'REFINED-POSE TRIANGULATION',
    'pycolmap/reused-sfm-reconstruction': 'COLMAP SFM RECONSTRUCTION',
    'legacy-da3': 'LEGACY DA3 INITIALIZATION'
  };
  return labels[backend] || 'UNSPECIFIED INITIALIZATION';
}

if (typeof module !== 'undefined' && module.exports) module.exports = { colmapInitializationLabel };
