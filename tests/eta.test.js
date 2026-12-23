import test from 'node:test'
import assert from 'node:assert/strict'
import { km, remainingSeconds } from '../examples/eta.js'

test('ETA falls as the rider moves closer, and includes service time',()=>{
  const point = lat => ({lat,lng:76.73})
  const seconds = lat => remainingSeconds(km(point(lat),point(30.650)),1)
  assert.equal(seconds(30.640),246)
  assert.equal(seconds(30.647),106)
  assert.equal(seconds(30.650),45)
  assert.equal(remainingSeconds(0,0),0)
})
