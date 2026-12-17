import './producer-environment.mjs';
import {prepare, compile, assemble} from '../producers/dxmt/build.mjs';
import {recipeMain} from './build-source.mjs';

export {prepare, compile, assemble};
recipeMain(import.meta, {prepare, compile, assemble});
