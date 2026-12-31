// Simple commands use the same planner and write checks as JSON item plans.
interface ItemCommandOptions { direct?: boolean; library?: string; parent?: string; position?: string; root?: string; identity?: string }
interface ItemCommandOperation { action: string; item?: string; name?: string; parent?: string; position?: string }

export function itemCommandPlan(command: string, args: string[], options: ItemCommandOptions) {
  if (!options.direct && (typeof options.library !== 'string' || !options.library.trim())) {
    throw new Error('Writes require --library with an explicit stopped test library from lab prepare or lab clone.');
  }
  let operation: ItemCommandOperation;
  if (command === 'folder') {
    if (args.length !== 2 || args[0] !== 'create') throw new Error('Use: folder create NAME --parent FOLDER --library TEST_LIBRARY');
    operation = { action: 'create-folder', name: args[1] };
  } else if (command === 'rename') {
    if (args.length !== 2) throw new Error('Use: rename ITEM NAME --library TEST_LIBRARY');
    if (options.parent !== undefined || options.position !== undefined) throw new Error('rename does not take --parent or --position. Use move to change the location.');
    operation = { action: 'rename', item: args[0], name: args[1] };
  } else if (command === 'move') {
    if (args.length !== 1) throw new Error('Use: move ITEM --parent FOLDER --library TEST_LIBRARY');
    operation = { action: 'move', item: args[0] };
  } else throw new Error(`Unknown item command: ${command}`);
  if (command !== 'rename') {
    if (typeof options.parent !== 'string' || !options.parent) throw new Error('Set --parent to an active folder path, folder UUID, or / for the selected root.');
    operation.parent = options.parent;
    if (options.position !== undefined) operation.position = options.position;
  }
  return { ...(options.root !== undefined && { root: options.root }),
    ...(options.identity !== undefined && { identity: options.identity }), operations: [operation] };
}
