/**
 * Placed inside the existing <Canvas>: hands the existing WebGLRenderer to the performance collector
 * (renderer.info counters, WebGL context-loss events, GPU string). Renders nothing and does not touch
 * the scene, camera or render loop. Does nothing unless ?perf=1.
 */
import { useEffect } from 'react'
import { useThree } from '@react-three/fiber'
import { perf } from './collector'
import { isPerfEnabled } from './perfConfig'

export function PerfProbe() {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  useEffect(() => {
    if (!isPerfEnabled()) return
    perf.install()
    return perf.attachRenderer(gl, scene)
  }, [gl, scene])
  return null
}
