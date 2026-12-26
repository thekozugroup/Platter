import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { type z } from 'zod';
import {
  type createUserRequestSchema,
  type updateUserRequestSchema,
  type Paginated,
  type User,
  type UserRole,
} from '@platter/shared';
import { api } from '@/lib/api-client.js';
import { queryKeys } from '@/lib/query.js';

/** Neither request schema exports a named type in `@platter/shared`; inferred rather than
 *  hand-typed so this can never drift from what the API actually validates. */
type CreateUserRequest = z.infer<typeof createUserRequestSchema>;
type UpdateUserRequest = z.infer<typeof updateUserRequestSchema>;

/** `listUsersQuerySchema` lives only in `routes/users.ts`, not `@platter/shared`. */
export interface UserListParams {
  page?: number;
  perPage?: number;
  search?: string;
  role?: UserRole;
  suspended?: boolean;
}

function usersListKey(params: UserListParams) {
  return [...queryKeys.users.all, 'list', params] as const;
}

export function useUsers(params: UserListParams = {}): UseQueryResult<Paginated<User>> {
  return useQuery({
    queryKey: usersListKey(params),
    queryFn: () =>
      api.get<Paginated<User>>('/users', {
        query: params as Record<string, string | number | boolean | undefined>,
      }),
  });
}

export function useUser(userId: string | undefined): UseQueryResult<User> {
  return useQuery({
    queryKey: queryKeys.users.detail(userId ?? ''),
    queryFn: () => api.get<User>(`/users/${userId}`),
    enabled: Boolean(userId),
  });
}

// React Query retains mutation variables on success and error. Password-bearing
// requests go directly to the API. Only returned user records enter the cache.
function useUserWrite<Input>(write: (input: Input) => Promise<User>) {
  const client = useQueryClient();
  const [isPending, setPending] = useState(false);
  const pending = useRef(false);
  async function mutate(
    input: Input,
    callbacks: { onSuccess: (user: User) => void; onError: (error: unknown) => void },
  ) {
    if (pending.current) return;
    pending.current = true;
    setPending(true);
    try {
      const user = await write(input);
      client.setQueryData(queryKeys.users.detail(user.id), user);
      callbacks.onSuccess(user);
    } catch (error) {
      callbacks.onError(error);
    } finally {
      pending.current = false;
      setPending(false);
      void client.invalidateQueries({ queryKey: queryKeys.users.all });
    }
  }
  return { mutate, isPending };
}

export function useCreateUser() {
  return useUserWrite((body: CreateUserRequest) => api.post<User>('/users', body));
}

export interface UpdateUserInput {
  userId: string;
  patch: UpdateUserRequest;
}

export function useUpdateUser() {
  return useUserWrite(({ userId, patch }: UpdateUserInput) =>
    api.patch<User>(`/users/${userId}`, patch),
  );
}

export interface DeleteUserInput {
  userId: string;
  /** Reassign the target's servers here instead of refusing the delete. */
  transferTo?: string;
}

export function useDeleteUser(): UseMutationResult<{ ok: true }, Error, DeleteUserInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, transferTo }: DeleteUserInput) =>
      api.delete<{ ok: true }>(`/users/${userId}`, { query: { transferTo } }),
    onSuccess: (_result, { userId }) =>
      queryClient.removeQueries({ queryKey: queryKeys.users.detail(userId) }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.users.all }),
  });
}
