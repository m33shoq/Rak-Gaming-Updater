// Relative to the selected WoW directory. Windows treats case and both separators alike.
export function getInstallTarget(file: FileData): string {
	return [...file.relativePath.split(/[\\/]/), file.fileName]
		.filter(part => part && part !== '.').join('/').toLowerCase();
}

export function isSameFile(file1: FileData, file2: FileData): boolean {
	return file1.fileName === file2.fileName &&
		file1.displayName === file2.displayName &&
		file1.hash === file2.hash &&
		file1.packageHash === file2.packageHash &&
		file1.relativePath === file2.relativePath;
}
