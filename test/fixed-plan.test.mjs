import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "../dist/index.js";

const common = () => ({
  projectId: "project", exportId: "main",
  profile: { renderer:"canvas-1", encoder:"webcodecs-1", width:1920, height:1080,
    fps:{ numerator:30000, denominator:1001 }, sampleRate:48000, channels:2, container:"mp4",
    videoCodec:"avc", audioCodec:"aac", bitrate:6000000, audioBitrate:192000 },
  frameCount:125, framesPerSegment:60, segmentIdPrefix:"scene-",
  dependencyKey:"stable-content-v1",
});

test("fixed planner normalizes a partial tail and produces identical old checkpoint identities", () => {
  const input=common();
  const plan=sdk.prepareFixedExportPlan(input);
  const explicit=sdk.prepareExportPlan({...input,segments:[0,60,120].map((startFrame,i)=>({
    id:"scene-"+i,startFrame,endFrameExclusive:Math.min(startFrame+60,125),dependencyKey:"stable-content-v1",
  }))});
  assert.deepEqual(plan,explicit);
  assert.equal(plan.segments[2].audioEndSample,200200);
  assert.ok(Object.isFrozen(plan) && plan.segments.every(Object.isFrozen));
});

test("range fingerprints keep unrelated segments reusable and expose stable read-only inputs", () => {
  const callbacks=[];
  const input=common();
  const first=sdk.prepareFixedExportPlan(input);
  const changed=sdk.prepareFixedExportPlan({...input,dependencyKey(span){
    assert.ok(Object.isFrozen(span));
    callbacks.push([span.id,span.startFrame,span.endFrameExclusive]);
    return span.id==="scene-1"?"changed":"stable-content-v1";
  }});
  assert.deepEqual(callbacks,[["scene-0",0,60],["scene-1",60,120],["scene-2",120,125]]);
  assert.deepEqual(first.segments.map((seg,i)=>seg.reuseIdentity===changed.segments[i].reuseIdentity),[true,false,true]);
});

test("bad layouts are rejected before callbacks and missing keys cannot silently cache", () => {
  let calls=0;
  const key=()=>{calls++;return "safe";};
  for(const override of [
    {frameCount:0},{frameCount:Infinity},{frameCount:125.5},
    {framesPerSegment:0},{framesPerSegment:0.5},{framesPerSegment:Infinity},
    {frameCount:10001,framesPerSegment:1},{frameCount:50000000},{segmentIdPrefix:"../"},
    {segmentIdPrefix:9},{projectId:"../unsafe"},
  ]) {
    assert.throws(()=>sdk.prepareFixedExportPlan({...common(),dependencyKey:key,...override}),sdk.ExportPlanError);
  }
  assert.equal(calls,0);
  for(const dependencyKey of [undefined, "", () => undefined, async () => "never treated as proof"]) {
    assert.throws(()=>sdk.prepareFixedExportPlan({...common(),dependencyKey}),sdk.ExportPlanError);
  }
});

test("different frame ranges change checkpoints even when segment IDs and keys are stable", () => {
  const input=common();
  const first=sdk.prepareFixedExportPlan(input);
  const changed=sdk.prepareFixedExportPlan({...input,frameCount:126});
  assert.deepEqual(first.segments.map((seg,i)=>seg.reuseIdentity===changed.segments[i].reuseIdentity),[true,true,false]);
});
