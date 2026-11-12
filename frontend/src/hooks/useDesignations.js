import { useState, useEffect, useCallback, useMemo } from 'react';
import { toast } from 'react-toastify';
import { employeeService } from '../services/employeeService';

const toOption = (d) => ({ label: d.Role, value: d.Role });

export const useDesignations = () => {
  const [roles, setRoles] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    // Through apiClient so the login token is sent (this API now requires login)
    employeeService.getdesignation()
      .then(data => { if (!cancelled) setRoles(data.map(toOption)); })
      .catch(() => { if (!cancelled) toast.error('Failed to load designations'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const designations = useMemo(() => [{ label: 'Select', value: '' }, ...roles], [roles]);

  // Save a custom designation to the DB and add it to the list without refetching everything
  const addDesignation = useCallback(async (role) => {
    const saved = await employeeService.addDesignation(role);
    setRoles(prev => (prev.some(r => r.value === saved.Role) ? prev : [...prev, toOption(saved)]));
    return saved;
  }, []);

  return { designations, loading, addDesignation };
};
