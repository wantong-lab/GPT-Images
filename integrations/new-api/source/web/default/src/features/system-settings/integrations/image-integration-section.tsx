/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Image } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useAuthStore } from '@/stores/auth-store'

import {
  getImageIntegrationSettings,
  updateImageIntegrationSettings,
} from '../api'
import {
  SettingsForm,
  SettingsSwitchContent,
  SettingsSwitchRow,
} from '../components/settings-form-layout'
import { SettingsPageFormActions } from '../components/settings-page-context'
import { SettingsSection } from '../components/settings-section'
import {
  buildImageIntegrationSettingsPayload,
  canConfigureImageIntegration,
} from '../lib/image-integration'

export function ImageIntegrationSection() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const { auth } = useAuthStore()
  const canConfigure = canConfigureImageIntegration(auth?.user?.role)
  const query = useQuery({
    queryKey: ['image-integration-settings'],
    queryFn: getImageIntegrationSettings,
    enabled: canConfigure,
    staleTime: 0,
  })
  const [enabled, setEnabled] = useState(false)
  const [publicURL, setPublicURL] = useState('')
  const [currentRevision, setCurrentRevision] = useState(0)
  const [candidateVersion, setCandidateVersion] = useState(0)
  const [candidatePhase, setCandidatePhase] = useState('none')
  const [webServiceKey, setWebServiceKey] = useState('')
  const [workerServiceKey, setWorkerServiceKey] = useState('')

  useEffect(() => {
    if (!query.data) return
    setEnabled(query.data.image_generation_enabled)
    setPublicURL(query.data.image_generation_public_url)
    setCurrentRevision(query.data.current_revision ?? 0)
    setCandidateVersion(query.data.candidate_version)
    setCandidatePhase(query.data.candidate_phase)
  }, [query.data])

  const mutation = useMutation({
    mutationFn: updateImageIntegrationSettings,
    onSuccess: (data) => {
      setEnabled(data.image_generation_enabled)
      setPublicURL(data.image_generation_public_url)
      setCurrentRevision(data.current_revision ?? 0)
      setCandidateVersion(data.candidate_version)
      setCandidatePhase(data.candidate_phase)
      setWebServiceKey('')
      setWorkerServiceKey('')
      queryClient.invalidateQueries({ queryKey: ['status'] })
      queryClient.invalidateQueries({ queryKey: ['system-options'] })
      try {
        window.localStorage.removeItem('status')
      } catch {
        /* empty */
      }
      toast.success(t('Setting updated successfully'))
    },
    onError: () => toast.error(t('Save failed')),
  })

  const handleSave = () => {
    const needsKeys =
      currentRevision === 0 &&
      candidatePhase !== 'prepared' &&
      candidatePhase !== 'committed'
    const payload = buildImageIntegrationSettingsPayload(
      enabled,
      publicURL,
      currentRevision,
      candidateVersion,
      needsKeys ? { web: webServiceKey, worker: workerServiceKey } : undefined
    )
    if (!payload) {
      toast.error(t('Enter a valid HTTPS origin'))
      return
    }
    mutation.mutate(payload)
  }

  const isLoading = query.isLoading || query.isFetching

  if (!canConfigure) return null

  return (
    <SettingsSection title={t('Image Integration')}>
      {query.isError && (
        <Alert variant='destructive'>
          <AlertTitle>{t('Failed to load')}</AlertTitle>
          <AlertDescription>
            <button
              type='button'
              className='underline'
              onClick={() => query.refetch()}
            >
              {t('Retry')}
            </button>
          </AlertDescription>
        </Alert>
      )}
      <SettingsForm>
        <SettingsSwitchRow>
          <SettingsSwitchContent>
            <Label>{t('Enable image generation')}</Label>
            <p className='text-muted-foreground text-sm'>
              {t('Show the image generation entry in the New API sidebar.')}
            </p>
          </SettingsSwitchContent>
          <Switch
            checked={enabled}
            onCheckedChange={setEnabled}
            disabled={isLoading || mutation.isPending}
          />
        </SettingsSwitchRow>
        {enabled && (
          <div data-settings-form-span='full' className='grid gap-2'>
            <div className='flex items-center gap-2'>
              <Image className='size-4' aria-hidden='true' />
              <Label htmlFor='image-generation-public-url'>
                {t('Svelte public URL')}
              </Label>
            </div>
            <Input
              id='image-generation-public-url'
              type='url'
              value={publicURL}
              onChange={(event) => setPublicURL(event.target.value)}
              placeholder='https://images.example.com'
              disabled={isLoading || mutation.isPending}
              autoComplete='url'
            />
            <p className='text-muted-foreground text-sm'>
              {t('Use an HTTPS origin without a path, query, or fragment.')}
            </p>
            {currentRevision === 0 &&
              candidatePhase !== 'prepared' &&
              candidatePhase !== 'committed' && (
                <>
                  <Label htmlFor='image-web-service-key'>{t('Web service key')}</Label>
                  <Input
                    id='image-web-service-key'
                    type='password'
                    value={webServiceKey}
                    onChange={(event) => setWebServiceKey(event.target.value)}
                    autoComplete='new-password'
                    disabled={isLoading || mutation.isPending}
                  />
                  <Label htmlFor='image-worker-service-key'>{t('Worker service key')}</Label>
                  <Input
                    id='image-worker-service-key'
                    type='password'
                    value={workerServiceKey}
                    onChange={(event) => setWorkerServiceKey(event.target.value)}
                    autoComplete='new-password'
                    disabled={isLoading || mutation.isPending}
                  />
                </>
              )}
          </div>
        )}
        <SettingsPageFormActions
          onSave={handleSave}
          isSaving={mutation.isPending || isLoading}
          isSaveDisabled={isLoading}
          saveLabel='Save Changes'
          savingLabel='Saving...'
        />
      </SettingsForm>
    </SettingsSection>
  )
}
