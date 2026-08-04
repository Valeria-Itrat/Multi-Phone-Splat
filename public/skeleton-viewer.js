(function () {
  const BONES = [
    ['nose', 'left_eye'], ['nose', 'right_eye'],
    ['left_eye', 'left_ear'], ['right_eye', 'right_ear'],
    ['left_shoulder', 'right_shoulder'],
    ['left_shoulder', 'left_elbow'], ['left_elbow', 'left_wrist'],
    ['right_shoulder', 'right_elbow'], ['right_elbow', 'right_wrist'],
    ['left_shoulder', 'left_hip'], ['right_shoulder', 'right_hip'],
    ['left_hip', 'right_hip'],
    ['left_hip', 'left_knee'], ['left_knee', 'left_ankle'],
    ['right_hip', 'right_knee'], ['right_knee', 'right_ankle']
  ];

  class SkeletonViewer {
    constructor(rootElement) {
      this.rootElement = rootElement;
      this.data = null;
      this.frameIndex = 0;
      this.dynamicGroup = null;
      this.bodyMesh = null;
      this.bodyFrames = [];
      this.bodyVisible = false;
      this.initialized = false;
      this.initializePromise = null;
    }

    async initialize() {
      if (this.initialized) return;
      if (!this.initializePromise) {
        this.initializePromise = Promise.all([
          import('three'),
          import('/vendor/OrbitControls.js')
        ]).then(([THREE, controlsModule]) => {
          this.THREE = THREE;
          this.scene = new THREE.Scene();
          this.scene.background = new THREE.Color(0x0d1117);
          this.camera = new THREE.PerspectiveCamera(42, 1, 0.01, 100);
          this.camera.up.set(0, -1, 0);
          this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
          this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
          this.renderer.outputColorSpace = THREE.SRGBColorSpace;
          this.rootElement.replaceChildren(this.renderer.domElement);
          this.controls = new controlsModule.OrbitControls(this.camera, this.renderer.domElement);
          this.controls.enableDamping = true;
          this.controls.dampingFactor = 0.08;
          this.controls.screenSpacePanning = true;
          this.scene.add(new THREE.HemisphereLight(0xdcecff, 0x19202a, 2));
          this.scene.add(new THREE.AxesHelper(0.3));
          this.addTagOrigin();
          this.resizeObserver = new ResizeObserver(() => this.resize());
          this.resizeObserver.observe(this.rootElement);
          this.renderer.setAnimationLoop(() => {
            this.controls.update();
            this.renderer.render(this.scene, this.camera);
          });
          this.initialized = true;
          this.resize();
        });
      }
      return this.initializePromise;
    }

    addTagOrigin() {
      const THREE = this.THREE;
      const marker = new THREE.Mesh(
        new THREE.RingGeometry(0.075, 0.095, 4),
        new THREE.MeshBasicMaterial({ color: 0xf05aa6, side: THREE.DoubleSide })
      );
      marker.rotation.x = Math.PI / 2;
      marker.rotation.z = Math.PI / 4;
      marker.name = 'Tag0 origin';
      this.scene.add(marker);
    }

    async load(data) {
      await this.initialize();
      this.data = data;
      this.frameIndex = 0;
      this.clearSceneObjects();
      this.addRigCameras(data.cameras || {});
      this.addFloor(data.frames || []);
      this.setFrame(0);
      this.reset();
    }

    async loadBody(metadata, runId) {
      await this.initialize();
      const query = file => `/api/human4d/body-file?run=${encodeURIComponent(runId)}&file=${encodeURIComponent(file)}`;
      const [facesBuffer, ...frameBuffers] = await Promise.all([
        fetch(query(metadata.faces)).then(response => {
          if (!response.ok) throw new Error('Could not load fitted body faces');
          return response.arrayBuffer();
        }),
        ...metadata.frames.map(frame => fetch(query(frame.file)).then(response => {
          if (!response.ok) throw new Error(`Could not load fitted body frame ${frame.index}`);
          return response.arrayBuffer();
        }))
      ]);
      if (this.bodyMesh) {
        this.scene.remove(this.bodyMesh);
        this.disposeObject(this.bodyMesh);
      }
      this.bodyFrames = frameBuffers.map(buffer => new Float32Array(buffer));
      const geometry = new this.THREE.BufferGeometry();
      geometry.setIndex(new this.THREE.BufferAttribute(new Uint32Array(facesBuffer), 1));
      geometry.setAttribute('position', new this.THREE.BufferAttribute(this.bodyFrames[0], 3));
      const material = new this.THREE.MeshBasicMaterial({
        color: 0x2879bd,
        transparent: true,
        opacity: 0.68,
        side: this.THREE.DoubleSide,
        depthWrite: true,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1
      });
      this.bodyMesh = new this.THREE.Mesh(geometry, material);
      this.bodyMesh.name = 'fitted-body';
      this.bodyVisible = true;
      this.scene.add(this.bodyMesh);
      this.setBodyFrame(this.frameIndex);
    }

    setBodyFrame(index) {
      if (!this.bodyMesh || !this.bodyFrames.length) return;
      const positions = this.bodyFrames[Math.max(0, Math.min(index, this.bodyFrames.length - 1))];
      this.bodyMesh.geometry.setAttribute('position', new this.THREE.BufferAttribute(positions, 3));
      this.bodyMesh.geometry.computeBoundingSphere();
      this.bodyMesh.visible = this.bodyVisible;
    }

    setBodyVisible(visible) {
      this.bodyVisible = Boolean(visible);
      if (this.bodyMesh) this.bodyMesh.visible = this.bodyVisible;
    }

    clearBody() {
      if (this.bodyMesh) {
        this.scene.remove(this.bodyMesh);
        this.disposeObject(this.bodyMesh);
      }
      this.bodyMesh = null;
      this.bodyFrames = [];
      this.bodyVisible = false;
    }

    clearSceneObjects() {
      for (const name of ['rig-cameras', 'rig-floor', 'skeleton-frame']) {
        const object = this.scene.getObjectByName(name);
        if (object) {
          this.scene.remove(object);
          this.disposeObject(object);
        }
      }
    }

    disposeObject(object) {
      object.traverse(child => {
        child.geometry?.dispose?.();
        if (Array.isArray(child.material)) child.material.forEach(material => material.dispose?.());
        else child.material?.dispose?.();
      });
    }

    cameraWorldMatrix(cameraData) {
      const values = cameraData.worldToCamera?.flat?.();
      if (!values || values.length !== 16) return null;
      return new this.THREE.Matrix4().set(...values).invert();
    }

    addRigCameras(cameras) {
      const THREE = this.THREE;
      const group = new THREE.Group();
      group.name = 'rig-cameras';
      const linePositions = [];
      Object.values(cameras).forEach(cameraData => {
        const matrix = this.cameraWorldMatrix(cameraData);
        if (!matrix) return;
        const position = new THREE.Vector3().setFromMatrixPosition(matrix);
        const forward = new THREE.Vector3(0, 0, -1).transformDirection(matrix);
        linePositions.push(...position.toArray(), ...position.clone().addScaledVector(forward, 0.28).toArray());
        const marker = new THREE.Mesh(
          new THREE.BoxGeometry(0.055, 0.04, 0.08),
          new THREE.MeshBasicMaterial({ color: 0x4d9ad4, wireframe: true })
        );
        marker.matrixAutoUpdate = false;
        marker.matrix.copy(matrix);
        group.add(marker);
      });
      if (linePositions.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(linePositions, 3));
        group.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x7bc4f4 })));
      }
      this.scene.add(group);
    }

    allPoints(frames) {
      return frames.flatMap(frame => Object.values(frame.joints || {}).flatMap(joint =>
        Array.isArray(joint.point) && joint.point.length === 3 ? [new this.THREE.Vector3(...joint.point)] : []
      ));
    }

    addFloor(frames) {
      const THREE = this.THREE;
      const points = this.allPoints(frames);
      const bounds = points.length ? new THREE.Box3().setFromPoints(points) : new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
      this.skeletonBounds = bounds;
      const size = bounds.getSize(new THREE.Vector3());
      const gridSize = Math.max(2, size.x * 2.2, size.z * 2.2);
      const grid = new THREE.GridHelper(gridSize, 20, 0x586878, 0x28323d);
      grid.position.set(bounds.getCenter(new THREE.Vector3()).x, bounds.max.y + 0.08, bounds.getCenter(new THREE.Vector3()).z);
      grid.name = 'rig-floor';
      this.scene.add(grid);
    }

    setFrame(index) {
      if (!this.data?.frames?.length) return null;
      this.frameIndex = Math.max(0, Math.min(index, this.data.frames.length - 1));
      const previous = this.scene.getObjectByName('skeleton-frame');
      if (previous) {
        this.scene.remove(previous);
        this.disposeObject(previous);
      }
      const frame = this.data.frames[this.frameIndex];
      const joints = frame.joints || {};
      const THREE = this.THREE;
      const group = new THREE.Group();
      group.name = 'skeleton-frame';
      const bonePositions = [];
      BONES.forEach(([start, end]) => {
        if (!joints[start]?.point || !joints[end]?.point) return;
        bonePositions.push(...joints[start].point, ...joints[end].point);
      });
      if (bonePositions.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(bonePositions, 3));
        group.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0xe7edf4 }))); 
      }
      this.addJointPoints(group, Object.values(joints).filter(joint => Number(joint.inlierCount) >= 3), 0x39d8a0, 9);
      this.addJointPoints(group, Object.values(joints).filter(joint => Number(joint.inlierCount) < 3), 0xe9a139, 8);
      this.scene.add(group);
      this.setBodyFrame(this.frameIndex);
      return frame;
    }

    addJointPoints(group, joints, color, size) {
      if (!joints.length) return;
      const geometry = new this.THREE.BufferGeometry();
      geometry.setAttribute('position', new this.THREE.Float32BufferAttribute(joints.flatMap(joint => joint.point), 3));
      group.add(new this.THREE.Points(geometry, new this.THREE.PointsMaterial({ color, size, sizeAttenuation: false })));
    }

    reset() {
      if (!this.initialized) return;
      const THREE = this.THREE;
      const bounds = this.skeletonBounds;
      const center = bounds?.getCenter(new THREE.Vector3()) || new THREE.Vector3(0, 0, 1);
      const size = bounds?.getSize(new THREE.Vector3()) || new THREE.Vector3(1, 1, 1);
      const distance = Math.max(size.x, size.y, size.z, 0.6) * 2.1;
      this.camera.position.set(center.x + distance, center.y - distance * 0.45, center.z + distance);
      this.camera.up.set(0, -1, 0);
      this.controls.target.copy(center);
      this.controls.update();
    }

    resize() {
      if (!this.renderer) return;
      const width = Math.max(1, this.rootElement.clientWidth);
      const height = Math.max(1, this.rootElement.clientHeight);
      this.renderer.setSize(width, height, false);
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
    }
  }

  window.SkeletonViewer = SkeletonViewer;
})();
