/* ============================================================
   server/lib/pipeline-paths.js — where the character pipeline lives

   LUMINA_PIPELINE_DIR  overrides <lumina>/pipeline   (tests, spare instances)
   LUMINA_DATA_DIR      overrides <lumina>/data       (pipeline-jobs.json)

   Tests must point both at temp folders so they never write the
   real pipeline/ or data/ folders.
   ============================================================ */
'use strict';

const path = require('path');

const IS_PKG = typeof process.pkg !== 'undefined';
const BASE_DIR = IS_PKG ? path.dirname(process.execPath) : path.resolve(__dirname, '..', '..');

const PIPELINE_DIR = process.env.LUMINA_PIPELINE_DIR
    ? path.resolve(process.env.LUMINA_PIPELINE_DIR)
    : path.join(BASE_DIR, 'pipeline');
const DATA_DIR = process.env.LUMINA_DATA_DIR
    ? path.resolve(process.env.LUMINA_DATA_DIR)
    : path.join(BASE_DIR, 'data');

const CONCEPTS_DIR = path.join(PIPELINE_DIR, 'concepts');

module.exports = {
    BASE_DIR,
    PIPELINE_DIR,
    DATA_DIR,
    CONCEPTS_DIR,
    APPROVED_DIR: path.join(CONCEPTS_DIR, 'approved'),
    GENERATED_DIR: path.join(CONCEPTS_DIR, 'generated'),
    REJECTED_DIR: path.join(CONCEPTS_DIR, 'rejected'),
    TRASH_DIR: path.join(PIPELINE_DIR, 'trash'),
    WORKFLOW_PATH: path.join(PIPELINE_DIR, 'workflows', 'hunyuan_character.json'),
    TRACKER_PATH: path.join(PIPELINE_DIR, 'tracker.json'),
    JOBS_FILE: path.join(DATA_DIR, 'pipeline-jobs.json')
};
