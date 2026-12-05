import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {KARTSIM} from './config.mjs';

export async function createStockKartInput() {
  const module = pathToFileURL(path.join(KARTSIM, 'client/src/input/driving-input.ts'));
  const {DrivingAction, DrivingInputAccumulator} = await import(module.href);
  const keys = new DrivingInputAccumulator();
  const neutral = {...keys, snapshotView: {...keys.snapshotView}};

  return (vehicle, action) => {
    Object.assign(keys, vehicle.runtime.stockKeyState ?? neutral);
    const dispatch = (key, down) => keys.dispatchOne({action: key, down},
      command => vehicle.handleDrivingCommand(command, keys.snapshot()));

    if (Boolean(keys.forwardSource) !== Boolean(action.forward)) dispatch(DrivingAction.Forward, Boolean(action.forward));
    if (Boolean(keys.reverseSource) !== Boolean(action.reverse)) dispatch(DrivingAction.Reverse, Boolean(action.reverse));
    if (keys.rawDriftHeld && !action.drift) dispatch(DrivingAction.Drift, false);
    if (keys.leftHeld && action.steer !== 1) dispatch(DrivingAction.SteerLeft, false);
    if (keys.rightHeld && action.steer !== -1) dispatch(DrivingAction.SteerRight, false);
    if (!keys.leftHeld && action.steer === 1) dispatch(DrivingAction.SteerLeft, true);
    if (!keys.rightHeld && action.steer === -1) dispatch(DrivingAction.SteerRight, true);
    if (!keys.rawDriftHeld && action.drift) dispatch(DrivingAction.Drift, true);
    if (action.boost) dispatch(DrivingAction.UseItemOrBooster, true);

    const input = {...keys.snapshot()};
    vehicle.runtime.stockKeyState = {...keys, snapshotView: {...input}};
    return input;
  };
}
