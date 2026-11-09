'use client';

import * as THREE from 'three';
import { useEffect, useRef } from 'react';

const vertexShader = `
  uniform float uTime;
  uniform float uAspect;
  uniform float uPixelRatio;
  uniform float uPointSize;
  uniform float uWaveHeight;
  uniform float uWavelength;
  uniform float uChoppiness;
  uniform float uWindAngle;
  uniform float uSwell;
  uniform float uSwellRadius;
  uniform float uPointerActive;
  uniform vec2 uPointer;
  uniform vec4 uRipples[3];
  uniform float uFoam;
  uniform float uFog;

  varying float vCrest;
  varying float vDepth;

  void main() {
    float x = (uv.x - 0.5) * 80.0 * uAspect;
    float z = mix(-90.0, 14.0, uv.y);
    vec2 position = vec2(x, z);
    vec2 wind = vec2(cos(uWindAngle), sin(uWindAngle));
    float wavelength = max(0.25, uWavelength);
    float phaseA = dot(position, wind) * 0.68 / wavelength - uTime * 0.72;
    float phaseB = dot(position, normalize(wind + vec2(0.72, 0.38))) * 0.94 / wavelength - uTime * 0.48;
    float phaseC = dot(position, normalize(wind + vec2(-0.4, 0.9))) * 1.18 / wavelength - uTime * 0.86;
    float wave = sin(phaseA) * 0.58 + sin(phaseB) * 0.29 + sin(phaseC) * 0.13;
    float crest = pow(smoothstep(0.28, 0.92, wave), 2.8) * uChoppiness;
    float height = wave * uWaveHeight * 0.72;

    if (uPointerActive > 0.5 && uSwell > 0.0) {
      float pointerDistance = distance(position, uPointer);
      float pointerInfluence = exp(-pointerDistance * pointerDistance / (uSwellRadius * uSwellRadius * 5.0));
      height += sin(uTime * 1.8 - pointerDistance * 1.5) * pointerInfluence * uSwell;
    }

    for (int i = 0; i < 3; i++) {
      if (uRipples[i].w > 0.5) {
        float age = uTime - uRipples[i].z;
        if (age >= 0.0 && age < 5.0) {
          float distanceToRipple = distance(position, uRipples[i].xy);
          float ring = distanceToRipple - age * 5.5;
          height += sin(ring * 2.6) * exp(-ring * ring * 0.34) * exp(-age * 0.65) * 0.7;
        }
      }
    }

    vec3 displaced = vec3(x, height, z);
    vec4 viewPosition = modelViewMatrix * vec4(displaced, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    gl_PointSize = (uPointSize + crest * 0.3) * uPixelRatio * mix(0.7, 1.2, uv.y);
    gl_PointSize *= clamp(24.0 / -viewPosition.z, 0.45, 1.5);

    vCrest = clamp(crest * uFoam, 0.0, 1.0);
    vDepth = mix(0.12, 1.0, pow(uv.y, max(0.15, uFog)));
  }
`;

const fragmentShader = `
  uniform vec3 uWaterColor;
  uniform vec3 uFoamColor;
  uniform float uGlow;

  varying float vCrest;
  varying float vDepth;

  void main() {
    vec2 point = gl_PointCoord - 0.5;
    float radius = length(point);
    float core = 1.0 - smoothstep(0.24, 0.5, radius);
    float halo = exp(-radius * radius * 18.0) * uGlow;
    float alpha = (core + halo * 0.34) * vDepth;
    if (alpha < 0.025) discard;

    vec3 color = mix(uWaterColor, uFoamColor, vCrest);
    gl_FragColor = vec4(color, alpha);
    #include <colorspace_fragment>
  }
`;

export default function ContourTide() {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: 'low-power',
      });
    } catch (error) {
      console.error('Contour Tide could not initialize WebGL.', error);
      return;
    }

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 150);
    camera.position.set(0, 13, 20);
    camera.lookAt(0, 0, -14);
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.setAttribute('aria-hidden', 'true');
    renderer.domElement.style.display = 'block';
    container.appendChild(renderer.domElement);

    const clock = new THREE.Clock();
    const ripples = Array.from({ length: 3 }, () => new THREE.Vector4());
    const uniforms = {
      uTime: { value: 0 },
      uAspect: { value: 1 },
      uPixelRatio: { value: 1 },
      uPointSize: { value: 1.35 },
      uWaveHeight: { value: 1.4 },
      uWavelength: { value: 1.25 },
      uChoppiness: { value: 0.9 },
      uWindAngle: { value: 0 },
      uSwell: { value: 0.8 },
      uSwellRadius: { value: 7 },
      uPointerActive: { value: 0 },
      uPointer: { value: new THREE.Vector2() },
      uRipples: { value: ripples },
      uWaterColor: { value: new THREE.Color('#6e6e80') },
      uFoamColor: { value: new THREE.Color('#ffffff') },
      uFoam: { value: 1 },
      uFog: { value: 1 },
      uGlow: { value: 0.35 },
    };

    const geometry = new THREE.BufferGeometry();
    const material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    let particleCount = 0;
    let frameId: number | null = null;
    let visible = false;
    let disposed = false;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const raycaster = new THREE.Raycaster();
    const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const intersection = new THREE.Vector3();
    const pointerTarget = new THREE.Vector2();
    const pointer = new THREE.Vector2();
    const rippleCursor = { index: 0 };

    const rebuildParticles = (width: number, height: number) => {
      const scale = Math.min(1, Math.sqrt((width * height) / (1440 * 900)));
      const columns = Math.max(180, Math.round(620 * scale));
      const rows = Math.max(180, Math.round(520 * scale));
      particleCount = columns * rows;

      const positions = new Float32Array(particleCount * 3);
      const coordinates = new Float32Array(particleCount * 2);
      let index = 0;

      for (let row = 0; row < rows; row += 1) {
        const v = row / (rows - 1);
        for (let column = 0; column < columns; column += 1) {
          const u = column / (columns - 1);
          const offset = index * 3;
          const uvOffset = index * 2;
          const jitter = Math.sin(column * 12.9898 + row * 78.233) * 0.13;

          positions[offset] = u - 0.5 + jitter / columns;
          positions[offset + 1] = 0;
          positions[offset + 2] = v;
          coordinates[uvOffset] = u;
          coordinates[uvOffset + 1] = v;
          index += 1;
        }
      }

      geometry.setAttribute(
        'position',
        new THREE.BufferAttribute(positions, 3)
      );
      geometry.setAttribute('uv', new THREE.BufferAttribute(coordinates, 2));
      geometry.computeBoundingSphere();
    };

    const resize = () => {
      if (disposed) return;
      const { width, height } = container.getBoundingClientRect();
      if (!width || !height) return;

      const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      uniforms.uAspect.value = camera.aspect;
      uniforms.uPixelRatio.value = pixelRatio;
      rebuildParticles(width, height);
      render();
    };

    const render = () => {
      if (!disposed) renderer.render(scene, camera);
    };

    const stop = () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
    };

    const animate = () => {
      frameId = null;
      if (!visible || document.hidden || disposed) return;

      const elapsed = clock.getElapsedTime();
      uniforms.uTime.value = reducedMotion.matches ? 0 : elapsed;
      pointer.lerp(pointerTarget, 0.08);
      uniforms.uPointer.value.copy(pointer);
      render();

      if (!reducedMotion.matches) frameId = requestAnimationFrame(animate);
    };

    const start = () => {
      if (visible && !document.hidden && !disposed && frameId === null) {
        if (reducedMotion.matches) {
          render();
          return;
        }
        frameId = requestAnimationFrame(animate);
      }
    };

    const updatePointer = (event: PointerEvent | MouseEvent) => {
      const bounds = renderer.domElement.getBoundingClientRect();
      if (
        event.clientX < bounds.left ||
        event.clientX > bounds.right ||
        event.clientY < bounds.top ||
        event.clientY > bounds.bottom
      ) {
        uniforms.uPointerActive.value = 0;
        return;
      }

      const ndc = new THREE.Vector2(
        ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
        -((event.clientY - bounds.top) / bounds.height) * 2 + 1
      );
      raycaster.setFromCamera(ndc, camera);
      if (raycaster.ray.intersectPlane(ground, intersection)) {
        pointerTarget.set(intersection.x, intersection.z);
        uniforms.uPointerActive.value = reducedMotion.matches ? 0 : 1;
      }
    };

    const onClick = (event: MouseEvent) => {
      if (reducedMotion.matches) return;
      updatePointer(event);
      if (!uniforms.uPointerActive.value) return;

      const ripple = ripples[rippleCursor.index];
      ripple.set(pointerTarget.x, pointerTarget.y, uniforms.uTime.value, 1);
      rippleCursor.index = (rippleCursor.index + 1) % ripples.length;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
        return;
      }
      clock.start();
      start();
    };

    const onMotionChange = () => {
      stop();
      uniforms.uTime.value = 0;
      uniforms.uPointerActive.value = 0;
      start();
    };

    const observer = new IntersectionObserver(entries => {
      visible = entries.some(entry => entry.isIntersecting);
      if (visible) {
        clock.start();
        start();
      } else {
        stop();
      }
    });
    const resizeObserver = new ResizeObserver(resize);

    const particles = new THREE.Points(geometry, material);
    particles.frustumCulled = false;
    scene.add(particles);
    resizeObserver.observe(container);
    observer.observe(container);
    window.addEventListener('pointermove', updatePointer, { passive: true });
    window.addEventListener('click', onClick);
    document.addEventListener('visibilitychange', onVisibilityChange);
    reducedMotion.addEventListener('change', onMotionChange);
    resize();

    return () => {
      disposed = true;
      stop();
      observer.disconnect();
      resizeObserver.disconnect();
      window.removeEventListener('pointermove', updatePointer);
      window.removeEventListener('click', onClick);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      reducedMotion.removeEventListener('change', onMotionChange);
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0"
    />
  );
}
