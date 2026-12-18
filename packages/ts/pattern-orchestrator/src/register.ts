import { registerPattern } from '@crewcompose/adapter';
import { pattern } from './index.ts';

/** Importing this module registers orchestrator@1 for the whole process, where importing the package by name is not possible (a bundle). */
registerPattern(pattern);
