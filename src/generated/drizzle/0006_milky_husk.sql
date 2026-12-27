ALTER POLICY "repository_select" ON "repository" TO public USING (
  visibility = 'public'
  or (owner_id = nullif(current_setting('app.user_id', true), '')::uuid and organization_id is null)
  or exists (
    select 1 from repository_collaborator rc
    where rc.repository_id = repository.id and rc.user_id = nullif(current_setting('app.user_id', true), '')::uuid
  )
  or exists (
    select 1 from organization_member om
    where om.organization_id = repository.organization_id
      and om.user_id = nullif(current_setting('app.user_id', true), '')::uuid
  ));