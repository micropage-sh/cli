'use strict';
/**
 * In-memory stand-in for the save_page RPC (db.rpc('save_page', ...)), with
 * the server's checks in the server's order. Errors are shaped like the ones
 * request() throws for a PostgREST error response.
 */

function rpcError(status, code, message, details) {
  const err = new Error(message);
  err.status = status;
  err.data = { code, message, details: details === undefined ? null : JSON.stringify(details), hint: null };
  return err;
}

/**
 * @param {object} state
 * @param {object[]} state.builds   rows ({ id, number, status, raw_content, json_content })
 * @param {object} state.project    { active_build_id, page_revision }
 * @param {object[]} state.calls    every rpc call is pushed here as { name, args }
 * @param {object} [state.behavior] behavior.rpcError: throw it instead of saving;
 *   behavior.beforeRpc(): runs first, to simulate a concurrent write
 */
function makeRpc({ builds, project, calls, behavior = {} }) {
  return async (name, args) => {
    calls.push({ name, args });
    if (name !== 'save_page') throw rpcError(404, 'PGRST202', `Could not find the function public.${name}`);
    if (behavior.beforeRpc) behavior.beforeRpc();
    if (behavior.rpcError) throw behavior.rpcError;

    if (project.page_revision == null) project.page_revision = 0;
    const build = builds.find((b) => String(b.id) === String(args.p_build_id));
    if (!build) throw rpcError(404, 'PT404', 'build_not_found');
    if (args.p_expected_revision != null && Number(args.p_expected_revision) !== project.page_revision) {
      throw rpcError(409, 'PT409', 'page_revision_conflict', {
        current_revision: project.page_revision,
        active_build_id: project.active_build_id,
      });
    }
    if (build.status !== 'draft' && build.status !== 'failed') {
      throw rpcError(409, 'PT409', 'build_not_editable', { build_id: build.id, status: build.status });
    }

    const isActive = String(project.active_build_id) === String(build.id);
    const changed = build.raw_content !== args.p_raw_content;
    build.raw_content = args.p_raw_content;
    build.json_content = args.p_json_content;
    if (isActive && changed) project.page_revision += 1;
    if (!isActive) {
      project.active_build_id = build.id;
      project.page_revision += 1;
    }
    return {
      build_id: build.id,
      build_number: build.number,
      build_status: build.status,
      active_build_id: project.active_build_id,
      page_revision: project.page_revision,
    };
  };
}

module.exports = { makeRpc, rpcError };
