import { jest } from '@jest/globals';
import { assertMediaId, deleteThread } from '../../src/infrastructure/threads/threadsClient.js';

describe('assertMediaId', () => {
	test('accepts numeric ids', () => {
		expect(assertMediaId('17912345678901234')).toBe('17912345678901234');
	});

	test.each(['/evil.example/x', '//evil.example', '\\evil.example', '123/../me', '12a', '', null, 123, {}])(
		'rejects %p',
		(id) => {
			expect(() => assertMediaId(id)).toThrow('Invalid Threads media ID');
		},
	);
});

describe('deleteThread', () => {
	test('never issues a request for a non-numeric id', async () => {
		const spy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
		await expect(deleteThread('/evil.example/x', 'token_token_token', null)).rejects.toThrow('Invalid Threads media ID');
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});
});
