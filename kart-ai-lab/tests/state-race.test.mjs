import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultStateRace, validateStateRace, wantsInstant, defaultPreview, validatePreview, archiveRace } from '../src/state-race-policy.mjs';

test('EX decisions respect available charge and live speed and heading', () => {
  const observation=Array(28).fill(0);
  const vehicle={tuning:{instAccelGaugeLength:1000,instAccelGaugeMinUsable:250},
    runtime:{instantGauge:300,instantAccelerationActive:false,cachedDisplaySpeedKmh:205}};
  const settings=validateStateRace({...defaultStateRace,instantMin:180,instantAngle:.15});
  assert.equal(wantsInstant(settings,observation,vehicle),true);
  observation[10]=.3;
  assert.equal(wantsInstant(settings,observation,vehicle),false);
  observation[10]=0;
  vehicle.runtime.instantGauge=249;
  assert.equal(wantsInstant(settings,observation,vehicle),false);
  assert.throws(()=>validateStateRace({...settings,instantGauge:NaN}));
});

test('physical preview starts from the actual live state and does not mutate the race', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {createTechniqueEnvironment}=await import('../src/technique-environment.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const {snapshotDrivingState,restoreDrivingState}=await import('../src/state-race-preview.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1'};
  const live=await createRecordedEnvironment(config), forecast=await createTechniqueEnvironment(config);
  for(let frame=0;frame<90;frame++) live.step(0);
  const snapshot=snapshotDrivingState(live);
  assert.ok(live.vehicle.wheels.roadDescriptor);
  restoreDrivingState(forecast,snapshot);
  assert.equal(forecast.vehicle.wheels.roadDescriptor,live.vehicle.wheels.roadDescriptor);
  assert.notEqual(forecast.vehicle.wheels.compression,live.vehicle.wheels.compression);
  const trial=forecast.step(3,8).observation;
  assert.equal(live.elapsed,snapshot.state.elapsed);
  assert.deepEqual(live.step(3,false,8).observation,trial);
  assert.equal(live.courseProgress(),forecast.courseProgress());
});


test('old preview checkpoints retain their fuel scoring and new ones can price overflow', () => {
  const {overflow,remaining,...legacy}=defaultPreview;
  assert.equal(validatePreview(legacy).overflow,0);
  assert.equal(validatePreview(legacy).remaining,0);
  assert.equal(validatePreview(defaultPreview).overflow,overflow);
  assert.equal(validatePreview(defaultPreview).remaining,remaining);
});


test('strategy search keeps a second driving style without replacing the global time leader', () => {
  const archive=new Map();
  const timeLeader={completed:true,timeMs:123392,highSpeedMs:3000,nitro:19,collisions:3};
  const quickerOffTheLine={...timeLeader,timeMs:126528,highSpeedMs:25000,nitro:23,collisions:7};
  assert.equal(archiveRace(archive,{id:'leader'},timeLeader),true);
  assert.equal(archiveRace(archive,{id:'different'},quickerOffTheLine),true);
  assert.equal(archiveRace(archive,{id:'slower in same cell'},{...timeLeader,timeMs:124000}),false);
  assert.equal(archiveRace(archive,{id:'unfinished'},{...timeLeader,completed:false}),false);
  assert.deepEqual([...archive.values()].map(item=>item.policy.id),['leader','different']);
});

test('stock 1574 geometry and local visual physics agree in the race and the forecast', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {createTechniqueEnvironment}=await import('../src/technique-environment.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:'cn-stock-v1'};
  const live=await createRecordedEnvironment(config), forecast=await createTechniqueEnvironment(config);
  for(const env of [live,forecast]) {
    const {vehicle}=env;
    assert.equal(vehicle.collisionShape.rawHalfWidth,Math.fround(.7339));
    assert.equal(vehicle.collisionShape.rawHalfLength,Math.fround(1.1108));
    assert.equal(vehicle.tuning.autoChargeLowSpeed,120);
    assert.equal(vehicle.tuning.wheelPosition,Math.fround(.8));
    assert.equal(env.signature.vehicleSetup,'cn-stock-v1');
  }
  const legacy=await createTechniqueEnvironment({...config,vehicleSetup:undefined});
  assert.equal(legacy.vehicle.collisionShape.rawHalfWidth,.9);
  assert.equal(legacy.signature.vehicleSetup,undefined);
});

test('stock transform mode reaches the release transformed slot and restores it in previews', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {createTechniqueEnvironment}=await import('../src/technique-environment.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const {snapshotDrivingState,restoreDrivingState}=await import('../src/state-race-preview.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:'cn-stock-v2'};
  const live=await createRecordedEnvironment(config), forecast=await createTechniqueEnvironment(config);
  assert.equal(live.vehicle.runtime.animationSlot,0);
  for(let tick=0;tick<70;tick++) live.step(0);
  assert.equal(live.vehicle.runtime.animationSlot,2);
  restoreDrivingState(forecast,snapshotDrivingState(live));
  assert.deepEqual(forecast.step(3,8).observation,live.step(3,false,8).observation);
  assert.equal(forecast.vehicle.runtime.animationSlot,live.vehicle.runtime.animationSlot);
});

test('the archive retains distinguishable pace and fuel results around the stock baseline', () => {
  const archive=new Map();
  const stock={completed:true,timeMs:117728,highSpeedMs:21088,nitro:18,collisions:5};
  const steadier={...stock,timeMs:117584,highSpeedMs:24080,nitro:21,collisions:8};
  assert.equal(archiveRace(archive,{id:'cleaner'},stock),true);
  assert.equal(archiveRace(archive,{id:'faster-boosting'},steadier),true);
  assert.equal(archive.size,2);
});

test('stock keyboard mode starts one drift per held Shift and applies real steering release edges', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:'cn-stock-v3'};
  const env=await createRecordedEnvironment(config);
  env.step(3,false,8);
  env.step(4,false,8);
  env.step(18,false,3);
  env.step(0,false,4);
  const edges=env.replay().controls.commands.filter(command=>command.kind.startsWith('drift'));
  assert.deepEqual(edges.map(({kind,active,direction})=>[kind,active,direction]),[
    ['drift-start',undefined,-1],['drift-stop',true,undefined],
    ['drift-stop',true,undefined],['drift-stop',false,undefined],
  ]);
  assert.equal(env.signature.action,'stock-keys-19-v1');
});

test('stock preview accepts longer drift holds without altering older strategies', () => {
  assert.equal(validatePreview(defaultPreview).sustainedDrift,false);
  const settings={...defaultPreview,sustainedDrift:true,longDriftFrames:36};
  assert.equal(validatePreview(settings).sustainedDrift,true);
  assert.equal(validatePreview(settings).longDriftFrames,36);
  assert.throws(()=>validatePreview({...settings,longDriftFrames:36.5}));
});

test('stock start boost follows the forward press at GO and is recorded', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const {startBooster,...legacy}=defaultPreview;
  assert.equal(validatePreview(legacy).startBooster,false);
  assert.equal(validatePreview({...legacy,startBooster:true}).startBooster,true);
  assert.throws(()=>validatePreview({...legacy,startBooster:1}));

  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:'cn-stock-v3'};
  const env=await createRecordedEnvironment(config);
  env.step(0,false,4,true);
  assert.equal(env.vehicle.runtime.physicsState,1);
  assert.equal(env.vehicle.state.nitro,0);
  assert.deepEqual(env.replay().controls.commands.filter(command=>command.kind==='start-race-booster'),
    [{timeMs:0,kind:'start-race-booster'}]);

  env.reset();
  env.step(11,false,7,true);
  env.step(0,false,4,true);
  assert.equal(env.vehicle.runtime.physicsState,0);
  assert.equal(env.replay().controls.commands.some(command=>command.kind==='start-race-booster'),false);
});

test('native-grid stock races settle on the road before the timed first input', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const {NATIVE_GRID_STOCK_SETUP}=await import('../src/technique-environment.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:NATIVE_GRID_STOCK_SETUP};
  const env=await createRecordedEnvironment(config);
  const observation=env.reset(0);
  const position={...env.vehicle.body.position};
  assert.equal(env.now,10480);
  assert.equal(env.elapsed,0);
  assert.equal(env.vehicle.runtime.raceMotionLocked,false);
  assert.ok(Math.abs(position.y-env.track.data.start.position.y)<.01);
  for(let i=0;i<10;i++) env.step(0,false,12,true);
  assert.equal(env.vehicle.runtime.animationSlot,2);
  assert.deepEqual(env.reset(0),observation);
  assert.deepEqual(env.vehicle.body.position,position);
});

test('adaptive driving compares profiles in copies of the current race', async () => {
  const {createAdaptiveRacePreview}=await import('../src/adaptive-race-preview.mjs');
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {snapshotDrivingState}=await import('../src/state-race-preview.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:'cn-stock-v3'};
  const env=await createRecordedEnvironment(config);
  const observation=env.reset();
  const snapshot=snapshotDrivingState(env);
  const provenance=structuredClone(env.nitroProvenance);
  const position=env.courseProgress();
  const run={nextStyleAt:position};
  const preview=validatePreview({...defaultPreview,adaptiveStyle:true});
  assert.throws(()=>validatePreview({...defaultPreview,adaptiveStyle:'true'}));

  const visited=new Set();
  const select=await createAdaptiveRacePreview(config,(_env,_obs,_action,_predict,_settings,style)=>{
    visited.add(style.fuel);
    return [0,32];
  });
  const chosen=await select(env,observation,()=>0,defaultStateRace,preview,run,()=>false);
  assert.equal(visited.size,4);
  assert.deepEqual(snapshotDrivingState(env),snapshot);
  assert.deepEqual(structuredClone(env.nitroProvenance),provenance);
  assert.equal(run.nextStyleAt,position+195);
  visited.clear();
  assert.equal(await select(env,observation,()=>0,defaultStateRace,preview,run,()=>false),chosen);
  assert.equal(visited.size,0);
});

test('adaptive profiles reuse the same physical predictions with different scoring', async () => {
  const {createRecordedEnvironment}=await import('../src/recording.mjs');
  const {createRacePreview}=await import('../src/state-race-preview.mjs');
  const {DEFAULT_CONFIG}=await import('../src/config.mjs');
  const config={...DEFAULT_CONFIG,vehicleId:1574,trainingMode:'state-race-preview-v1',vehicleSetup:'cn-stock-v3'};
  const env=await createRecordedEnvironment(config);
  for(let i=0;i<32;i++) env.step(0,false,4,i===0);
  const obs=env.observe();
  const predict=()=>0;
  const plan=await createRacePreview(config);
  const forecastCache={leaves:new Map()};
  plan(env,obs,0,predict,defaultStateRace,defaultPreview,{nextPreview:0,forecastCache,forecastPath:0});
  const entries=forecastCache.leaves.size;
  assert.ok(entries>0);

  const alternative={...defaultPreview,fuel:8,wall:55};
  const original=plan(env,obs,0,predict,defaultStateRace,alternative,{nextPreview:0});
  const cached=plan(env,obs,0,predict,defaultStateRace,alternative,{nextPreview:0,forecastCache,forecastPath:0});
  assert.deepEqual(cached,original);
  assert.equal(forecastCache.leaves.size,entries);
});

test('fuel and pace forecasts validate their shapes and estimate upcoming race conditions', async () => {
  const {createFuelForecast,createPaceForecast}=await import('../src/fuel-forecast.mjs');
  const layers=[[11,42],[42,26],[26,3]].map(([inputs,outputs])=>({
    weights:Array.from({length:outputs},()=>Array(inputs).fill(0)),bias:Array(outputs).fill(0),
  }));
  layers[0].weights[0][9]=1;
  layers[1].weights[0][0]=1;
  layers[2].weights[1][0]=1;
  const model={mean:Array(11).fill(0),scale:Array(11).fill(1),layers};
  assert.throws(()=>validatePreview({...defaultPreview,fuelForecast:model}));
  const preview=validatePreview({...defaultPreview,adaptiveStyle:true,fuelForecast:model});
  assert.throws(()=>validatePreview({...preview,fuelForecast:{...model,scale:Array(11).fill(0)}}));
  const route=[[0,0,0],[0,400,0],[70,400,0],[70,0,0],[0,0,0]];
  const predict=createFuelForecast(preview.fuelForecast,route);
  assert.equal(predict(250,0,0),0);
  assert.ok(predict(250,250,0)>predict(250,160,0));

  const pace={scale:Array(9).fill(1),layers:[[9,36],[36,24],[24,3]].map(([inputs,outputs])=>({
    weights:Array.from({length:outputs},()=>Array(inputs).fill(0)),bias:Array(outputs).fill(0),
  }))};
  assert.throws(()=>validatePreview({...defaultPreview,paceForecast:pace}));
  assert.throws(()=>validatePreview({...preview,paceForecast:{...pace,layers:[]}}));
  const time=createPaceForecast(validatePreview({...preview,paceForecast:pace}).paceForecast,route);
  assert.ok(time(250,250,0)<time(250,160,0));
  assert.ok(time(250,250,1)<time(250,250,0));

  const branchSearch={stride:200,lookahead:620,searchWidth:3,styles:5,wallMs:190,fuelMs:250,mix:.55};
  assert.deepEqual(validatePreview({...preview,paceForecast:pace,branchSearch}).branchSearch,branchSearch);
  assert.throws(()=>validatePreview({...preview,paceForecast:pace,branchSearch:{...branchSearch,styles:30}}));

  const racingLine={length:80,step:4,points:Array.from({length:20},(_,i)=>[i*4,0])};
  assert.throws(()=>validatePreview({...preview,paceForecast:pace,racingLine}));
  assert.deepEqual(validatePreview({...preview,paceForecast:pace,racingLine,
    branchSearch:{...branchSearch,styles:7}}).racingLine,racingLine);
});


test('opening drift settings survive checkpoint validation without changing old checkpoints', () => {
  const launchTune={minSpeed:135,fuel:28,pending:.55,cooldown:160,horizon:1808,durations:[3,6,9,13,21,29],used:2};
  const checkpoint=validatePreview({...defaultPreview,launchTune});
  assert.deepEqual(checkpoint.launchTune,launchTune);
  assert.equal(validatePreview(defaultPreview).launchTune,undefined);
  assert.throws(()=>validatePreview({...defaultPreview,launchTune:{...launchTune,durations:[0]}}),/起步漂移/);
  assert.throws(()=>validatePreview({...defaultPreview,launchTune:{...launchTune,horizon:1809}}),/起步漂移/);
});
